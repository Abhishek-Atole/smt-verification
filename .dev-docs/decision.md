# Decision Log

A running log of decisions taken on this system, each with its *why* — the reasoning,
the approach chosen, and which alternatives were rejected and why. Append, don't overwrite.
Dev-only; excluded from client deployments.

## How to read an entry: CLAIMED vs VERIFIED

Every factual statement in here is one of two things, and they are not interchangeable. When an
entry does not say, assume **CLAIMED**.

* **VERIFIED** — measured or reproduced, and the entry shows the output, the query, or the test
  name that proves it. Someone can re-run it. Example: "26 snapshots written; `still_null = 0`;
  scratch dropped."
* **CLAIMED** — inferred from reading the code, or asserted from memory, and *not* demonstrated.
  Useful, but it has not been checked against a running system.

Why this is written down: this log has been wrong before precisely because an inference was recorded
in the same voice as a measurement, and later relied on. Two entries in the record now contradict
each other for that reason. If you are about to act on an entry, the minimum is to confirm it is
tagged VERIFIED — and if it is not, treat it as a lead rather than a fact.

**Superseded text** keeps its place in the file, marked inline with
`> **SUPERSEDED (<date>).** …` and a pointer to what replaced it. Do not delete a wrong entry; a wrong
entry that is still visible is what stops the next person repeating it.

---

## 2026-08-26 — Trial (skip-BOM) sessions: supervisor-only, no QA approval, separate view

**Context:** "Skip-BOM" changeovers exist for **data collection** — the user calls them
*trial sessions*. Previously starting one required a QA/skip-approver sub-form (role + name +
remarks) and the resulting session was visible to everyone, including operators who then hit a
403 when trying to open one they didn't own. Two intertwined concerns were addressed together:
**(B1)** the legacy Active-Sessions list was unscoped, and **(B2)** the trial-session model
itself (who starts them, who sees them, how they're presented).

**Decisions & why:**

1. **`bomVerificationSkipped = true` *is* the trial marker — no new table, no migration.**
   The boolean column already exists (`lib/db/src/schema/sessions.ts:56`, NOT NULL default
   false), so `= true` cleanly means "trial" and `= false` means "production". *Rejected:* a
   dedicated `sessionType` enum or a separate trials table — both are migrations for a
   distinction an existing column already encodes.

2. **Trial creation is supervisor-only, with NO QA approval step.** Verbatim requirement:
   trials are for data collection, *"only the supervisor can start this type of changeover"* and
   *"no QA approval is required."* Dropped the entire skip-approver sub-form + its server-side
   approver validation; replaced it with a supervisor-only 403 gate at `POST /sessions`
   (`sessions.ts`). For provenance the creating supervisor is still recorded in the existing
   `bomSkipApproverRole/Name/At` columns at insert (`role: "supervisor"`, name = creator), and
   the audit action string stays `bom_skip_approved` (description reworded) so existing audit
   consumers don't break. *Rejected:* keeping the approver workflow (explicitly unwanted);
   inventing a new audit action (would silently drop from any consumer filtering on the old one).

3. **Visibility — operators never see trials; supervisor + qa (+ admin superuser) do.**
   `GET /verification/sessions/active` now excludes `bomVerificationSkipped = true` rows for
   operators and returns the flag on every row so the client can bucket. *Rejected:* filtering
   client-side only (operators would still receive trial data over the wire).

4. **(B1) Operator Active-Sessions list scoped to own sessions.** The legacy list query was
   unscoped, so operators saw sessions they couldn't open — the list contradicted the
   `requireLegacySessionOwnership` IDOR guard (`sessions.ts:32-76`). The list SQL now **mirrors
   that guard exactly**: an operator sees a session only if `operatorName === actor.name` OR they
   are co-owned via `changeoverOperatorsTable` for `actor.id`. qa/supervisor/admin still see all.
   *Why mirror, not re-invent:* "listed" must equal "openable," or we just move the 403 around.

5. **Display — a separate "Trial / Data Collection" section on the same Active Sessions page.**
   The supervisor/qa view splits `filtered` into `productionSessions` / `trialSessions`; the
   trial section (amber heading) renders only when non-empty. Shared `renderSessionList(rows)`
   helper so both sections use identical table/card markup. *Rejected:* a separate page (user
   chose same page); a mere badge (user wanted the two kept visually separate).

**Touches:** `artifacts/api-server/src/routes/sessions.ts` (supervisor gate + insert provenance
+ audit wording), `artifacts/api-server/src/routes/verification.ts` (operator scoping + trial
exclusion + `bomVerificationSkipped` on each row), `artifacts/feeder-scanner/src/feeder/pages/NewSession.tsx`
(supervisor-only "Trial Session" checkbox, approver sub-form removed), `artifacts/feeder-scanner/src/feeder/pages/ActiveSessions.tsx`
(interface field + Production/Trial section split). No schema or migration. API bundle rebuilt
clean (`node build.mjs`, exit 0); frontend rebuild is the user's responsibility.

**Quiz gate:** passed — Q1 only a supervisor may start a trial; Q2 operators see their own
production sessions only; Q3 trials in a separate section on the Active Sessions page.

---

## 2026-08-22 — Final report cleanup (logo, de-clutter, splice-when-empty)

**Context:** The "final report" was congested, its logo was missing, and it still showed a
splice section when a changeover had no splices. Two separate surfaces are involved: the
on-screen report page (`artifacts/feeder-scanner/src/pages/session-report.tsx`) and the
server-generated PDF (`artifacts/api-server/src/routes/sessions.ts`, route
`GET /sessions/:id/report/pdf`). The page's PDF button opens the server PDF; the in-file
client `exportPDF()` is dead code. Scope confirmed with the user: **both surfaces**; and
"remove that column" means **remove the whole splice section when empty**.

**Decisions & why:**

1. **PDF logo path — resolve from `__dirname`, not `process.cwd()`.**
   `getLogoPath()` fell back to `path.resolve(process.cwd(), "artifacts/api-server/...")`.
   The dev script runs the server from `artifacts/api-server/` (`DOTENV_CONFIG_PATH=../../.env`),
   so those cwd-relative paths double-nested (`artifacts/api-server/artifacts/api-server/...`)
   and never existed → `getLogoPath()` returned null → PDF drew the `CO_SHORT` text box.
   `COMPANY_LOGO_PATH` is empty and `VITE_LOGO_URL` unset, so no env override saved it.
   Fixed by resolving the two bundled defaults from `__dirname` (the esbuild bundle defines
   `globalThis.__dirname` via its banner; `app.ts:219` already relies on this), making the
   lookup cwd-independent: `dist/index.mjs` → `../assets/ucal-logo.png` (exists).
   *Rejected:* hardcoding an absolute path (not portable); requiring an env var (silent
   failure if unset, which is the current bug).

2. **Info-grid de-clutter — hide cards with empty/placeholder values.**
   Both grids padded themselves with `—`/`N/A` cards (PDF: 20 cards incl. often-empty
   PCB/Engineer/QA-Method/Machine/Line; page: 14 cards). Chose a principled, non-destructive
   rule: filter out any card whose value is empty, `—`, or `N/A` before rendering, and reflow
   the grid (PDF rows now computed from the filtered count instead of a hardcoded 4).
   UI-only — no DB or API-contract change; the underlying data is untouched.
   *Rejected:* subjectively deleting specific "unimportant" fields (I'd be guessing which
   matter); deleting empty values from the DB (destructive, wrong layer).

3. **Splice section — render only when there are splices.**
   PDF already early-returned when `spliceRows.length === 0` (correct, kept as-is), and its
   "Splices — N recorded" info card is now dropped when the count is 0. The on-screen section
   was gated only on the `showSplices` customize toggle and rendered a "No splicing records
   found." row when empty; changed the gate to `showSplices && splices.length > 0` and removed
   the now-dead empty-state branch. The customize toggle still works when splices exist.
   *Rejected:* a collapsed/expandable placeholder (user chose full removal).

**Touches:** `artifacts/api-server/src/routes/sessions.ts` (logo path + info grid),
`artifacts/feeder-scanner/src/pages/session-report.tsx` (info grid + splice section).
No schema, API contract, or dependency changes. Typecheck clean on both packages.

**Quiz gate:** passed — Q1 section fully removed, Q2 broken cwd-relative path, Q3 UI-only
empty cards hidden.

---

## 2026-08-22 — Report PDF: remove footer to kill 2 trailing blank pages

**Context:** The generated PDF report (`GET /sessions/:id/report/pdf`) came out as 3 pages
for session 17 — the first with content, the next two blank. A / landscape, margins 20.

**Root cause:** `drawFooter()` positioned its two `doc.text()` lines at `pageH - 24` and
`+12` below that. In pdfkit, when a `doc.text()` baseline exceeds `page.height -
margins.bottom`, the library auto-creates a new page to hold the "overflowing" text. The
footer sat inside the 20 pt bottom margin, so each footer line tripped that rule and pdfkit
appended a fresh page — the trailing pages were blank because nothing else drew on them.

**Decision & why — remove the footer entirely (not a margin tweak).**
Deleted `drawFooter` (its definition + the single call in the render sequence) and the
now-orphaned `SYS_TITLE` const (it was referenced only inside the footer). Verified the
footer's content was redundant: the **generation timestamp** ("Generated …") and **page
number** ("PAGE 1 OF 1") already live in the header band, and **operator** is already a card
in the info grid — so nothing informational was lost. `_pageNum` is kept (still used by the
header and the content-pagination `addPage` blocks).
*Rejected:* the margin-zero workaround (temporarily set `doc.page.margins.bottom = 0` around
the footer draw, keeping the footer). It would have preserved a footer whose every field is
already shown elsewhere — added state juggling for duplicate data. User chose full removal.

**Touches:** `artifacts/api-server/src/routes/sessions.ts` only (footer fn + call + orphaned
const). No schema, API contract, or dependency changes. Typecheck clean; rebuilt bundle and
regenerated the session-17 PDF → **pdfinfo reports 1 page**, logo and all content intact.

**Quiz gate:** passed — cause = footer text past the bottom margin (pdfkit auto-pagination);
fix = remove the footer.

---

## 2026-08-22 — Free Scan Mode: report showed zero scan records (UI + PDF)

**Context:** After completing a Free Scan Mode session, neither the on-screen report page nor
the PDF showed any scan records — the table was empty on both surfaces.

**Root cause (verified against live DB + running API, not just code reading):** the scans are
persisted correctly — `scan_records` had 8 rows for free-scan session 21, 5 for session 18.
The failure was purely in report-*building*. Both surfaces are fed by one shared server
function, `buildSessionReportPayload` (`sessions.ts`), consumed by `GET /sessions/:id/report`
(UI) and `GET /sessions/:id/report/pdf`. Its legacy path fetches all scans, then builds
`reportRows` by mapping over **BOM items** (`bomItems.map(...)`) and *finding* a scan for each.
Free Scan Mode has **no BOM** (`bom_id` is NULL → `bomItems = []`), so `reportRows` came out
`[]` even though `scannedCount` correctly reported 8. Both readers render `reportRows`, so both
showed nothing. Proven: `/report` JSON returned `reportRows=0, scannedCount=8` for free-scan
21/18, vs `reportRows=3` for BOM control 17.

**Decision & why — build rows from the scans when there is no BOM.**
In the legacy branch of `buildSessionReportPayload`, `reportRows` is now `bomItems.length === 0
? scans.map(scan => …) : bomItems.map(item => …)`. The free-scan branch turns each scan record
into a row directly (`scannedValue` = spoolBarcode ?? internalIdScanned ?? scannedMpn; status,
lotCode, scannedAt, verificationMode from the scan), leaving BOM-derived columns (ref-des,
expected MPN, package, internal P/N, mpn/make 1–8) blank — there is no BOM to compare against,
so `matchedAs` is "—". The existing BOM `map` body is the untouched `else` branch. Also changed
`totalBomItems` to fall back to `scans.length` when there are no BOM items, so the header's
Feeders card and completion % reflect the scans instead of being stuck at 0.
*Rejected:* iterating scans via synthesized pseudo-BOM-items so the old `.map + .find` path
runs unchanged — `.find` returns the first scan per feeder, so duplicate-feeder scans (the
"duplicate-accept guard" makes these possible in free scan) would render the same scan twice.
Direct `scans.map` yields one correct row per scan. *Rejected:* attaching a dummy BOM (pollutes
data) and hiding the free-scan table (that's the bug, not a fix).

**Touches:** `artifacts/api-server/src/routes/sessions.ts` only (two edits in
`buildSessionReportPayload`). No schema, API contract, client, or dependency changes — one
server fix corrects both surfaces. Typecheck clean; rebuilt + restarted :3000. Verified:
free-scan 21 → `reportRows=8`, 18 → 5, 16 → 2, 15 → 3; BOM control 17 unchanged at 3. Rendered
the session-21 PDF → 1 page, all 8 feeders listed with scanned value / lot / PASS / time, logo
intact.

**Quiz gate:** passed on re-ask — Q1 first answered "scans aren't saved" (contradicted by the
DB: 8 rows present); corrected with evidence, re-asked, user then chose "No BOM → zero rows
built". Q2 shared builder, Q3 build rows from scans — both correct first time.

---

## 2026-08-23 — GitHub release v2.1.1 (private repo, token download, direct updates)

**Context:** User asked to cut a GitHub release so the code can be pulled with `wget` and
updated directly. Repo `Abhishek-Atole/smt-verification` is private. User decisions (via
AskUserQuestion): stay **private** + token-authenticated downloads; ship a **full source
tarball** (secrets excluded); **commit all 22** uncommitted files as one release commit;
**merge to main, then tag** (explicit one-time override of the standing "don't push to main").

**Decisions & why:**

1. **Tag = `v2.1.1`.** `scripts/deploy-client.sh` hardcodes `RELEASE_TAG="v2.1.1"`, so tagging
   v2.1.1 lets the existing deploy script work unmodified. (package.json versions are still
   0.0.0/1.0.0 — not reconciled; deploy script is the source of truth for the release name.)
2. **One release commit of all 22 files**, then `git checkout main && merge --ff-only` (main
   was 0 behind / 7 ahead → clean fast-forward), push main, annotated tag, push tag.
3. **Tarball built with `git archive` from the tag, excluding `.dev-docs`.** `git archive`
   inherently omits `.env` and every untracked file. `.dev-docs` IS committed now (part of the
   22) but is dev-only per the client-deploy-hygiene rule, so it is excluded from the deployable
   asset via `:(exclude).dev-docs` pathspec — committed to the private repo, kept out of what
   ships. Verified: tarball has 0 `.env`, 0 `.dev-docs`, `.env.example` present.
   *Rejected:* a tracked `.gitattributes export-ignore` (would be a 23rd file beyond the
   authorized 22); shipping a prebuilt dist (user chose full source).
4. **Release assets:** source tarball + `.sha256` (so `wget` downloads are verifiable) +
   `update.sh` (fetch-latest → verify checksum → extract; uses `gh` else `GH_TOKEN`; never
   touches `.env`/DB). Update mechanism also documented in the release body so it's visible
   without downloading.

**Verification:** both packages typecheck clean; secret-scan of staged diff clean; release is
live (not draft); Option A (`gh release download` + `sha256sum -c`) → OK; Option B (`wget`
API tarball with token) → valid gzip, 0 `.env`. This decision.md entry is dev-only and left
uncommitted (excluded from the release by design).

---

## 2026-08-23 — Module 10: system security, device/IP restriction & access segregation

**Context:** Implement the full Module 10 spec (10.1–10.5): device categories + records
(10.1), per-request IP enforcement + no-code-deploy admin IP management (10.2), admin-
configurable security settings — device/IP mgmt, per-device-type session timeout, active-
sessions view + force logout, maintenance/lockdown toggle (10.3), separate login windows per
role that reject wrong-device/role credentials (10.4), general hardening — log attempts with
device_id/IP, configurable lockout, audit admin changes, optional TLS in transit (10.5).

**Architecture decisions (user, via AskUserQuestion — these ARE the quiz-gate answers):**

1. **Sequencing = all-at-once, one big change.** *Rejected:* incremental per-subsection PRs —
   user wanted the whole module landed together.
2. **IP enforcement = strict per-request (spec-literal).** Every request from an unlisted /
   blocked / pending device is rejected *before* auth by `deviceGuard`. *Rejected:* enforce
   only at login (weaker; a device that changes IP mid-session would keep access).
3. **Store login = separate window like admin** — own `/store` route + shell, still one SPA.
   *Rejected:* a role option on the shared login (spec wants an isolated entry point).
4. **DB-password rotation (10.3) = deferred entirely, not modelled.** Out of scope by explicit
   user choice; no schema or key-management surface added for it.

**Key implementation decisions & why:**

1. **Bootstrap allow-all when `devices` is empty.** `deviceGuard` lets every request through
   until the first device is registered, so enabling the feature on a fresh DB can't lock the
   admin out before they can add their own device. Verified live: `devices` count = 0 → normal
   requests pass. *Rejected:* deny-by-default from the first boot (guarantees lockout — no way
   to reach the admin UI to add the first device).
2. **Loopback is always trusted** → `deviceType = "server"`, allowed unconditionally. Same-box
   API calls and health checks must never be gated. Consequence, documented: the 403 block path
   can't be exercised from localhost — it's validated by unit-level IP matching + code review,
   not the local smoke test.
3. **Maintenance mode blocks non-`admin_device` traffic** (spec 10.3 lockdown). Admins retain
   access to lift it; everyone else is held out.
4. **Role↔device binding is hardcoded, enforced at login.** Admin portal login requires
   `admin_device`/`server`; a mismatch → 403 `device_role_mismatch`, audited
   `SECURITY_LOGIN_DEVICE_MISMATCH` + a failure `recordLoginEvent`. *Rejected:* a
   configurable role→device-type map (10.1 defines fixed categories; config adds surface with
   no requirement behind it — simplicity-first).
5. **Session timeout is per device type**, read from `security_settings`
   (end/store/admin columns, 60–86400 s), applied at token issue.
6. **`security_settings` is a single-row table** (`id = true` boolean PK, upserted via
   `onConflictDoUpdate`). One global config row; no accidental duplicates.
7. **IP validation via `isValidIpOrCidr`** (IPv4/IPv6 + CIDR bit-range checks) on every device
   create/update, so a malformed allow-list entry can't silently disable matching.
8. **Every device / settings mutation invalidates its in-memory cache**
   (`invalidateDeviceCache` / `invalidateSecuritySettingsCache`) and writes an audit event
   (`DEVICE_CREATED/UPDATED/DELETED`, `SECURITY_SETTINGS_UPDATED`, `SESSION_REVOKED`) — 10.2's
   "no code deploy" requires changes to take effect immediately, and 10.5 requires admin
   changes to be audited.
9. **`AUDIT_HMAC_SECRET` added to the deploy** (`deploy-client.sh` generates it + writes it to
   `.env`). The audit chain's `computeChainHash` throws without it, so the hardening audit trail
   (10.5) would silently not persist on a fresh install otherwise.
10. **TLS is optional and env-gated** (`TLS_CERT_PATH` + `TLS_KEY_PATH` → `https.createServer`,
    else plain HTTP). Correct default for a direct-LAN deploy; deploy script ships commented
    scaffolding + a note to set `COOKIE_SECURE=true` when TLS is on. *Rejected:* mandatory TLS
    (no cert exists on a fresh LAN box; would block first boot).

**Migration:** `lib/db/drizzle/0018_module10_devices_security.sql` — idempotent raw SQL for
existing DBs (enums `device_type`/`device_status`, `devices` + `security_settings` tables +
indexes, seeds the settings row). Fresh installs get the tables from `drizzle-kit push` in the
deploy (push auto-creates from schema); both paths converge.

**Touches:** schema (`lib/db` devices/security_settings + rebuilt `dist/*.d.ts`); api-server
(`ipMatch.ts` `isValidIpOrCidr`, `deviceGuard` middleware, `admin.ts` device/settings/session
routes + login role-binding, per-device session TTL, `index.ts` optional TLS); feeder-scanner
(admin `AccessControl` page + `api.ts` methods, `AdminNav`/`AdminGate` wiring, `storekeeper`
role in auth-context, `/store` gate/login/dashboard, `App.tsx` route prefix); infra
(`deploy-client.sh` AUDIT_HMAC_SECRET + TLS scaffolding). AUTO/auto-approve flows untouched.

**Verification:** both packages typecheck clean; api-server bundles (`dist/index.mjs` 5.1 mb);
migration 0018 applied to the live local DB (`DO DO CREATE TABLE CREATE INDEX CREATE INDEX
CREATE TABLE INSERT 0 1`), verified idempotent — enums/tables/settings-row present,
`devices` = 0 (bootstrap allow-all, no lockout risk). Live boot smoke test on :4123: health
200 (db ok), bad login **401** (deviceGuard passed loopback → handler ran), `/api/admin/ping`
200, startup logged `tls: false`. Block-path (403 from a non-matching device) not exercisable
from localhost by design (loopback trust) — covered by IP-match logic + review.

**Quiz gate:** satisfied by the four AskUserQuestion architecture decisions above, taken before
implementation; Module 10 was pre-approved as a unit, so no separate mid-build quiz.

---

## 2026-08-23 — Release v2.2.0: ship Module 10 to a fresh client + deploy-script fixes

**Context:** Client's old system was deleted; user wants a fresh install of the *latest* code
(with Module 10). That means committing Module 10 and pointing the deploy at a new tag. Pre-flight
of the fresh-install path surfaced two real deploy-script bugs, fixed here.

**Decisions & why:**

1. **New tag `v2.2.0`** (minor bump — additive feature). `v2.1.1` is pinned to `35df894` and
   contains no Module 10; the deploy checks out a tag, so a fresh Module-10 install needs its own
   tag. `deploy-client.sh:RELEASE_TAG` bumped `v2.1.1 → v2.2.0`.
2. **Fixed frontend build filter.** `deploy-client.sh` filtered `@workspace/feeder-scanner`, but
   the package is actually named **`infizent-technology-suite`**. pnpm exits 0 on "No projects
   matched", so under `set -e` the deploy would **silently skip the SPA build** — `STATIC_ROOT`
   empty, only the late "SPA served" smoke check failing after everything else deployed. Changed
   to `--filter infizent-technology-suite`. (This bug predates Module 10; it would have bitten a
   v2.1.1 deploy too — but the client was previously deployed from a build machine where dist
   already existed, so it went unnoticed.)
3. **Exclude dev-only docs from rsync.** rsync excluded only `node_modules/.git/dist`; `.dev-docs`,
   `docs`, and `.github` are tracked and would ship to the client, violating client-deploy-hygiene
   (`.dev-docs/decision.md` holds internal reasoning). Added `--exclude .dev-docs --exclude docs
   --exclude .github`. `.claude`/`CLAUDE.md` are untracked, so the tag worktree never contains
   them — no exclude needed. The rest of the tree (src, tsconfig, lockfile) must ship: the client
   builds in place.

**Verification (fresh-install path):** frontend `vite build` clean → `dist/public/index.html`
present (STATIC_ROOT target); `seed:users` creates `storekeeper1` from `SEED_STORE_PASSWORD`;
`pnpm push` creates the Module 10 tables on a fresh DB; empty `devices` → bootstrap allow-all (no
lockout); empty `security_settings` → `DEFAULT_SETTINGS` until first save. api-server typecheck +
build + 158 tests already green.

**Post-deploy operational note (must tell the client):** IP enforcement is OFF until the first
device is registered. Register the admin machine **first**, as an `admin_device` with its LAN IP,
status `active` — ideally from the server console (loopback is always trusted) so a mistake can't
lock anyone out. Recovery if locked out: work from the server box, or `DELETE FROM devices;`.

**Git:** committed on branch `release/v2.2.0` (main left at v2.1.1); local tag `v2.2.0`. Not pushed
— deploy reads the tag from the local repo worktree, so no push is required to deploy.

---

## 2026-08-25 — Fix: QA-approved splices render FAILED / "-" in the session report

**Context:** Two splices in session `SMT_20260825_000036` (feeder YSM-001, new spool
`C0603C472K5RACAUTO`) showed `STATUS=FAILED`, `MATCHED AS=-` in the SPLICE LOG even though they
matched MPN 1 and passed QA. Reported as "passed but shows failed."

**Root cause (read-path display bug — the data was always correct):** `splice_records` has no
`status`/`matchedAs` column; the report reconstructs those on read in `GET /sessions/:id/splices`
(sessions.ts) from a `feeder_splice` audit log via `buildSpliceResponse` / `parseSpliceAuditPayload`.
Three actions write to the **same** audit key (`entityType="feeder_splice"`,
`entityId="splice_<id>"`): `splice_recorded` (sessions.ts:2463 — carries `status`/`matchedAs`), and
the QA `splice_approved` / `splice_rejected` (verification.ts:2520/2582 — payload is only
`{qaResult,...}`, no `status`/`matchedAs`). The read loaded **all** of them into a `Map` keyed by
`entityId` with **no action filter and no ordering** (sessions.ts:2112), so the newer QA log
clobbered the good snapshot; `parseSpliceAuditPayload` then coerced the missing `status` → `"failed"`
and `matchedAs` → `""`. Hit **every** approved/rejected splice; a not-yet-QA'd splice displayed fine.

**Fix & why (one line, sessions.ts read query):** added `eq(auditLogsTable.action,
"splice_recorded")` to the audit-fetch `and(...)`. Only that action carries the match snapshot, so
QA logs can no longer overwrite it. Chosen over touching the write path or schema because it's the
single read site that reconstructs status (grep-confirmed), needs **no data backfill** (the good
`splice_recorded` logs still exist), and leaves QA semantics / `qaResult` untouched.

**Verification (read-only DB; API not yet restarted):** for the two splice ids —
`new_spool_matched_field=mpn1`, `qa_result=pass`; the audit table holds both a `splice_recorded`
(`status=verified`, `matchedAs="MPN 1 (KEMET)"`) and a `splice_approved` (empty) row per splice; the
fixed query (`action='splice_recorded'`) returns exactly one good row per splice. api-server
re-bundles clean (`node build.mjs`, exit 0). Effect after API restart: both rows render `VERIFIED` /
`MPN 1 (KEMET)`.

**Git:** uncommitted (commit-only-when-asked). Needs API rebuild + restart to take effect; not yet
deployed to client.

---

## 2026-08-26 — Live splicing → QA → report workflow (explicit `active_splicing` status)

**Context:** The splicing checkpoint was batch-oriented: the operator recorded all splices then
clicked one **SUBMIT TO QA** button; QA saw the session as a single row and had to click **Refresh**
manually; QA could not verify a splice until after submit; the operator could keep adding splices
after submitting (no status lock, backend accepted inserts regardless); and the loading→splicing /
splicing→report auto-redirects were unreliable. User's 6 requirements: (1) each completed splice
auto-submits to the QA queue one-by-one, visible live (~5s poll, no refresh); (2) after the operator
finishes, splicing input closes to a "waiting for confirmation" state; (3) after QA verifies
splicing, auto-redirect operator to the report; (4) after QA verifies loading, redirect operator to
splicing; (5) the waiting UI shows for **operator logins only**; (6) both `qa` and `supervisor` can
close/accept. Two surfaces: the operator session/splicing pages and the QA queue/detail pages
(`feeder-scanner`), plus the legacy sessions + verification routes (`api-server`).

**Decisions & why:**

1. **Add an explicit `active_splicing` session status (Option A), chosen over keeping `qa_confirmed`
   throughout (Option B).** Presented both to the user via AskUserQuestion; the user picked Option A
   twice for unambiguous queue/DB semantics — "being spliced right now" becomes its own status,
   distinct from a loading-confirmed session that hasn't started splicing. Lifecycle: first recorded
   splice flips `qa_confirmed → active_splicing` (in `POST /splices`); **Finish Splicing** flips
   `active_splicing → splicing_pending_qa`; QA close flips `→ completed`. Legacy
   `sessionsTable.status` is free-text `text` (schema line 45), so **no DB migration** — the cost is
   purely that every consumer listing `qa_confirmed` had to gain `active_splicing`. The
   must-not-miss site is the **session-context validator** (`context/session-context.tsx` union
   line 11 + `normalizeActiveSession` 52-61): miss it and the operator is bounced off the splicing
   page mid-work (normalize returns null → redirect to `/sessions`). Both options deliver the
   identical live-QA experience; A was chosen for clarity, not behavior.
   *Rejected:* Option B (no new status) — indistinguishable live experience but the queue could not
   tell "confirmed, not yet splicing" from "actively splicing," which the user wanted visible.

2. **Reliable redirects = `refetchIntervalInBackground: true` on the operator's session poll, not a
   new mechanism.** Root cause of the "broken redirect" bug was react-query pausing `refetchInterval`
   when the operator's tab is backgrounded, so QA's confirmation was never observed until refocus.
   The redirect effects themselves (`ActiveSession.tsx`) were already correct; the one-line query-
   option change makes the 5s poll survive backgrounding, so the redirect fires within ~5s of QA's
   action regardless of focus. Blast radius: one query. Also gated both redirect effects on
   `user?.role === "operator"` so a QA/supervisor viewing the same session isn't yanked away (req #5).
   *Rejected:* websockets (user explicitly said "without refresh" = polling is fine; ws is a much
   larger change for no additional benefit here).

3. **Complete-button gate uses `session.status !== "active_splicing"`, NOT `=== "splicing_pending_qa"`
   as the plan prose literally said — deliberate deviation.** The plan text said gate BOTH the
   **Complete QA Review** and **Approve All & Complete** buttons to `=== "splicing_pending_qa"`.
   Reading `handleComplete` (`QAVerificationDetail.tsx`) against the backend `/complete`
   (`verification.ts:2185`) showed the **Complete QA Review** button is shared by *two* flows: loading
   QA (scan-mode, `qa_in_review → qa_confirmed`) and splicing QA (`splicing_pending_qa → completed`).
   Gating it to `=== "splicing_pending_qa"` would have **hidden the Complete button for loading-QA
   scan-mode sessions** — a regression. Fix: gate the Complete button with
   `&& session.status !== "active_splicing"` — this blocks only the dangerous live-splice window
   (where `/complete` would fall into the non-splicing branch and wrongly revert `active_splicing →
   qa_confirmed`) while preserving both loading-QA (`qa_in_review`) and splicing-QA
   (`splicing_pending_qa`) completion. The **Approve All & Complete** button kept
   `=== "splicing_pending_qa"` because it only renders when `pendingSplices.length > 0`, which is a
   splicing-only condition anyway. The two `splicing_pending_qa` completion paths are mutually
   exclusive (Complete needs `pendingSplices === 0`; Approve-All needs `> 0`).
   *Why safe if ever hit directly via API:* the `active_splicing → qa_confirmed` revert is
   self-healing — the operator's next splice re-flips it to `active_splicing` and splice records
   persist; no backend `/complete` guard was added (kept within the plan boundary), since frontend
   button gating prevents QA reaching it through the UI.

4. **Finish Splicing reuses the existing submit-splicing-qa chain (relabel, not rebuild).** The
   `qa_confirmed|active_splicing → splicing_pending_qa` transition already existed as
   `handleSubmitSplicingQa` → `POST /submit-splicing-qa`; it just gained `active_splicing` as a valid
   pre-Finish status and was relabeled **SUBMIT TO QA → FINISH SPLICING** (button shows "END SESSION"
   when zero splices). Operator lockout is enforced on **both** layers: backend `POST /splices` 409
   guard (blacklist `splicing_pending_qa|completed|cancelled`, so `active|qa_confirmed|active_splicing`
   keep accepting inserts) and a frontend `splicingClosed` gate in `Splicing.tsx`.
   *Rejected:* auto-close on the last approval (no explicit Complete click) — would add an audit write
   inside `/approve` concurrent with the approval's own row (HMAC-chain risk) and leaves session-level
   `qaVerifiedById` attribution ambiguous when multiple QA users approved different splices. Kept QA's
   explicit Complete as the closure gesture.

**Ripple (status consumers that gained `active_splicing`):** `sessions.ts` (`ALLOWED_STATUSES`,
submit-splicing-qa guard/transition, `POST /splices` first-splice transition + 409 finish-lock);
`verification.ts` (`legacyQaStatuses`, `statusRank` rank 0, `pendingQa` special-case);
`session-context.tsx` (union + validator); `ActiveSession.tsx` (`isSpliceEligible`,
`verificationProgress.qaConfirmed`, background poll, role gates, relabel); `Splicing.tsx`
(`splicingClosed` lock + waiting panel); `QAVerificationQueue.tsx` (`StatusBadge` + Pending bucket +
silent 5s poll); `QAVerificationDetail.tsx` (complete-gating + 5s poll, skip while mutation in
flight); `ActiveSessions.tsx` (status badge). The changeover-enum `active_splicing`
(`verification.ts:2870`) is an **unrelated** handover state — deliberately left untouched.

**Verification:** all 8 edited source files type-clean via IDE diagnostics (empty results each). API
rebuild (`node build.mjs`) + restart with `.env` loaded, then two-browser (operator + QA) manual
verification is required to confirm live behavior. **Git:** uncommitted (commit-only-when-asked).

---

## 2026-08-29 — Splicing scan indication: distinct success signal on every step + strikes keyed by scanned value

**Trigger:** asked to verify the buzzers actually work in Splicing. The plumbing was already wired
and correct (every reject path routes through `recordFailure` → `registerScanResult(…, false)`;
`stopAlarm()`/`resetStrikes()` at save/`resetWorkflow`/`handleOverride`; `IndicationLight` mounted in
the authed shell at `App.tsx:152` so the blocking overlay covers both `/feeder/splicing` and
`/splicing`). Two real gaps surfaced. Scope was held to `Splicing.tsx` — `indication.ts`,
`RETRY_LIMIT = 5`, ActiveSession and Verification untouched.

1. **The four intermediate accept steps never signalled success — added `registerScanResult(key, true)`
   at all five accept sites.** Feeder accepted (`:648`), old spool (`:682`), new spool BOM-bypassed
   (`:723`), new spool matched (`:734`), lot code captured (`:760`) called only `showSuccessAlert`,
   which routes `use-notification.ts:98` → `playFeedback("success")` → `audio.ts:57` — the quiet
   660/880 sine at gain 0.08. The distinct arpeggio (C5→E5→G5→C6, gain 0.28) and the green LED fired
   only on the *final* save. Two consequences for the operator: accepts were far quieter than the
   rejects they were meant to contrast with, and — worse — after any failed step the LED pill stayed
   **red** through every subsequent success until the splice saved. Splicing was the only page with
   this asymmetry; ActiveSession already routes its local `playBuzzer("success")` into
   `signalSuccess()` (`ActiveSession.tsx:137`).
   *Why `registerScanResult(key, true)` and not a bare `signalSuccess()`:* the `ok:true` path also
   clears that key's strike counter, which is what makes gap 2's per-value semantics behave (a barcode
   that fails twice then passes needs three fresh strikes to escalate).

2. **Strikes now key off the SCANNED VALUE, not the feeder — `recordFailure` gained a required
   `scanKey` parameter.** It previously keyed `feederNumber || "splice"`, and since `recordFailure`
   runs *before* `setFeederNumber`, a `FEEDER_NOT_IN_BOM` reject keyed the literal string `"splice"`
   — so three bad scans of three *different* feeders piled onto one counter and tripped the alarm.
   Downstream it was per-feeder, so a feeder failing twice at oldSpool, passing, then failing once at
   newSpool alarmed on that first newSpool reject (strikes only cleared at save/reset/override, never
   on an intermediate accept). The approved plan specified "same scanned value"; this restores it.
   Keys per call site: `NO_BOM_LOADED` → raw `value`; `FEEDER_NOT_IN_BOM` → `normalizedFeeder`;
   `OLD_SPOOL_BOM_MISMATCH` / `NEW_SPOOL_MISMATCH` → raw `value`; API `MISSING_LOT_CODE` /
   `WRONG_FEEDER_ALLOCATION` / `OLD_SPOOL_BOM_MISMATCH` → `newSpool?.raw ?? ""`.
   The hand-built `Feeder … rejected N times` alarm message was dropped so `indication.ts` supplies
   its own default naming the rejected value — the feeder number is no longer the identity being
   counted, so quoting it in the alarm would have misdescribed the trigger.
   *Why `newSpool?.raw` for the API-failure path:* at that point the local `value` is the accept token
   or empty, while `raw` is the same barcode the newSpool step keys on — so a server rejection of a
   barcode accumulates with local rejections of that same barcode instead of starting a separate
   counter. On the `""` fallback `registerScanResult` skips strike tracking entirely and only buzzes,
   so no false alarm.
   *Why `scanKey` is required, not optional:* the compiler then catches any future `recordFailure`
   call site that forgets it. Cost is the reformatted parameter list; silent mis-keying is the failure
   mode being designed out.
   *Rejected:* keeping per-feeder keys and only fixing the empty-key case at the feeder step — smaller
   diff, but leaves rejects from different steps of one feeder accumulating together, which is not
   what the plan specified and produces alarms the operator cannot attribute to a specific barcode.

**Test coverage added:** `src/utils/__tests__/indication.test.ts` — 9 tests over the shared layer
(LED transitions, `ALARM_STRIKES` escalation boundary at exactly 3, per-key isolation, trim/uppercase
key normalization, `stopAlarm` returning to idle, `resetStrikes(key)`, and the `smt-indicator`
hardware-bridge event firing on every LED change) against a mocked `AudioContext`.

**Verification:** `pnpm run typecheck` clean; `pnpm run test` 25/25 across 2 files (16 pre-existing
NotificationSystem + 9 new); `pnpm run build:renderer` succeeded. **Limits of that evidence:** jsdom
with a mocked `AudioContext` proves the right functions fire with the right state transitions and that
oscillators start — it does **not** prove audio is audible at the station, which needs a browser check.
Also note the deployed client build is ~31 days old and predates this entire indication layer, so none
of it exists there until a deploy. **Git:** uncommitted (commit-only-when-asked).


---

## 2026-08-29 — Device guard fails CLOSED on an unreadable allow-list (Module 10.2 hardening)

**Context:** `deviceGuard` (mounted before auth on every `/api` request) decides whether a
request IP is a registered device. It reads the list via `deviceStore.getDevices()`, which used
to catch **every** error and return `[]`. The guard treats `[]` as "no devices registered yet →
bootstrap allow-all". So a dropped Postgres connection during a shift silently disabled IP
restriction: after the 10s cache TTL lapsed, every request re-queried, caught, returned `[]`, and
**every device on the network was admitted** — the only trace a `logger.warn` at most once per 60s.
Confirmed empirically with fake timers (see `device-store.test.ts`): stale cache serves for ~10s,
then it's allow-all. `matchesIp`/`isValidIpOrCidr`/`deviceGuard`'s 403 path also had **zero** test
coverage — the one function standing between operators and a locked-out line.

**Decision:** an unreadable allow-list is **not** an empty allow-list.
- `getDevices()` now distinguishes three cases:
  1. **Table missing** (Postgres `42P01`) → still fail **OPEN** (`[]` → bootstrap allow-all). A
     fresh install before the Module 10 migration has no list to read; failing closed here would
     403 the admin portal before any device could be registered, bricking first boot.
  2. **Any other error, with a recent good copy** → serve the **stale cache** for up to
     `STALE_GRACE_MS = 5min` (a Postgres restart / brief blip must not halt a running line). The
     cache is now genuinely *retained* on failure — previously `at` was only written on success, so
     it was never actually reused past the TTL. A 1s failure-backoff avoids hammering a down DB.
  3. **Any other error, no usable cache** → throw `DeviceLookupUnavailableError`.
- `deviceGuard` catches that error and returns **503 `device_check_unavailable`**, not 403.
  Loopback is checked *before* the lookup, so the server can still administer itself during an
  outage. Audited as new event `SECURITY_DEVICE_LOOKUP_UNAVAILABLE`.

*Why 503 not 403 (user's call, quiz-confirmed after correction):* 403 `device_not_allowed` tells an
operator their device was de-registered — they'd call an admin about a change that never happened.
503 says "temporarily unavailable, retry" — truthful about a DB fault, and semantically retryable.

*Why retain the stale cache first:* the failure mode we actually expect is a Postgres restart or a
few-second network blip, not a permanent outage. Serving the last-good list through that window
keeps a **registered** line running; only a sustained (>5min) outage with a cold cache escalates to
denial. `invalidateDeviceCache()` drops the stale copy too, so an admin de-registering a device
during a blip takes effect immediately rather than lingering for the grace window.

*Correcting the quiz record:* two of the user's first-round answers didn't match the code and were
verified against it before implementing — (a) the last-good list protects for ~10s, not "not at
all" and not "indefinitely"; the cache wasn't retained on error at all pre-change. (b) The `/24`
subnet rule cannot regress under fail-closed — `matchesIp` is pure arithmetic and never touches the
DB; the scenario that regresses is the **un-migrated fresh install**, which the `42P01` carve-out
protects. The second-round answers (table-missing vs connection-failed; ~10s-then-allow-all) were
correct and are the design.

*Rejected:* (a) fail closed on *all* errors — bricks fresh installs (case 1). (b) 503 immediately
with no stale-cache window — a 2-second DB blip would halt every registered line needlessly.
(c) Leaving it fail-open and only documenting — the whole point was to close the silent
restriction-disable, not annotate it.

**Test coverage added (three new files, all mutation-checked):**
- `ip-match.test.ts` — 25 tests over `matchesIp`/`isValidIpOrCidr`/`normalizeIp`/`isLoopback`:
  exact vs prefix, the `/24` dual-homed-client case, non-octet prefixes, `/0` and `/32` bounds,
  IPv4-mapped IPv6, IPv6 CIDR, cross-family and malformed → fail closed. **Surfaced a real defect,
  pinned as `KNOWN GAP`:** a trailing slash (`192.168.1.0/`) or trailing garbage (`…/24/8`, `…/ 24`)
  is accepted by `isValidIpOrCidr` and — for the bare trailing slash — `matchesIp` reads it as `/0`,
  i.e. **allow every address of that family**. `Number("")===0`, `Number.isInteger(0)` passes, and
  `matchesIp` short-circuits `bits===0` to true. One stray keystroke in the admin UI turns a subnet
  rule into allow-all, with a normal-looking device row. Pinned, not yet fixed (see below).
- `device-guard.test.ts` — 15 tests at the middleware level (the 403 path had never been
  exercised): loopback trust without DB hit, bootstrap allow-all, `/24` admitting `.108`/`.114`/
  mapped-IPv6, OPTIONS bypass, unregistered → 403 + `unregistered_device` audit, blocked/pending →
  403 + `device_<status>` audit, 403 body leaks no allow-list detail, maintenance 503 for non-admin
  + admin exemption, and the new fail-closed 503 (+ not-403, + audited, + loopback still in, +
  empty-table still bootstrap, + unexpected error still propagates). Mutation-tested: disabling the
  403 branch fails exactly the 3 block tests.
- `device-store.test.ts` — 11 tests over the store's own decision logic (mocked out of the guard
  tests): `42P01` → `[]`; empty table → `[]`; connection-failure/no-code/no-cache → throws; cause
  retained; stale-cache grace serves then abandons past 5min; recovery re-reads; invalidate drops
  the stale copy. Mutation-tested three ways (revert-to-fail-open, treat-all-errors-as-missing-table,
  break invalidate) — each fails the expected subset.

**Verification:** `pnpm exec tsc --noEmit` clean; `pnpm run test` **209 passed / 12 skipped, 20
files** (was 183/12 across 18 before this work; +36 new tests, +2 files, and the pre-existing
`security-hardening` verify-override tests updated). Those 4 tests had relied on the *old* fail-open
behaviour by accident — they route through the guard with a non-loopback `X-Forwarded-For` and the
shared db mock's `select` has no `.from`, so the lookup threw and was silently swallowed to
allow-all. They now stub `deviceStore` into explicit bootstrap mode, since they test verify-override,
not the guard. **Git:** uncommitted (commit-only-when-asked).

**Still open (reported, not changed here):**
- The `isValidIpOrCidr` trailing-slash / trailing-garbage leniency above — a stricter validator
  (reject empty or non-canonical prefix, reject >2 `/`-segments) is the fix; deferred as its own
  decision since it changes admin-input acceptance.
- CORS is a **separate** layer from the device guard and this change does **not** fix the
  blank-page-on-IP-drift issue: the browser still sends `Origin: http://<stale-ip>:4000`, which
  isn't in `ALLOWED_ORIGINS`, so `app.ts` still throws → `/assets/*` 500. That needs origin
  derivation from the server's own interfaces (or admin-config), tracked separately.

---

## 2026-08-30 — Strict CIDR validation: close the trailing-slash allow-all path (Module 10.2)

**Context:** the `KNOWN GAP` pinned in the 2026-08-29 entry above, now fixed. `isValidIpOrCidr`
split on `/` and ran the prefix through `Number()`. `Number("")` is `0`, `Number(" 24")` is `24`,
and `split("/")` silently discarded anything after the second segment. Three malformed forms were
therefore accepted and stored:

| Stored entry | Was read as | Effect |
|---|---|---|
| `192.168.1.0/` | `/0` | **matched every IPv4 address** — restriction silently off |
| `192.168.1.0/24/8` | `/24` | narrower than intended, not what the admin typed |
| `192.168.1.0/ 24` | `/24` | same |

The first is the serious one: a single stray keystroke in the admin Access Control form converted a
subnet restriction into allow-all, and the device row rendered normally, so nothing on screen or in
the logs indicated the network was unrestricted. Verified against the live code before changing
anything — a scratch probe confirmed `isValidIpOrCidr("192.168.1.0/") === true` and
`matchesIp("8.8.8.8", "192.168.1.0/") === true`. Also checked the live DB: `select count(*) from
devices` is **0**, so no production row ever exploited this (the guard is in bootstrap allow-all
mode on this install regardless).

**Decision:** one strict parser, `parseEntry()`, is now the single gate both `matchesIp` and
`isValidIpOrCidr` go through.
- At most one `/` in the entry; more is rejected outright rather than truncated.
- With a `/`, both sides must be non-empty, and the prefix must match `/^(?:0|[1-9]\d*)$/` —
  digits only, so empty string, whitespace, `+24`, `-1`, `024`, `0x18`, `1e1`, and `24.5` are all
  rejected instead of coerced.
- Any whitespace anywhere in the entry is rejected, including leading/trailing. The stored string
  must be exactly what `matchesIp` will later compare, and stray whitespace is a typo the admin
  should be shown rather than have silently absorbed.
- Range check unchanged (0–32 v4, 0–128 v6) but now applied after strict prefix parsing.
- `matchesIp` routes its own entry parsing through the same function, so validation and matching
  cannot drift apart — previously they were two separate implementations of the same rules.

*Why keep `/0` working:* `0.0.0.0/0` and `::/0` typed deliberately are a legitimate admin choice
(a site that wants no IP restriction while still using device rows for typing/roles). The fix
removes the **accidental** path to allow-all, not the capability. The test names encode this
distinction explicitly so a future reader doesn't "tidy up" the `/0` case away.

*Why a bare address is parsed as an implicit /32 (or /128):* it makes the single-address and CIDR
paths one code path instead of two, which is what removes the drift risk. Behaviour is unchanged —
a /32 mask comparison is exact equality.

**Startup audit (`lib/deviceIpAudit.ts`, new):** the validator now rejects malformed input at save
time, but rows written *before* this fix are still in the table. `auditStoredDeviceIps()` runs once
at boot (fire-and-forget from `index.ts`, after `listen`) and logs every stored `allowed_ip` that
fails strict validation, at `error` level, naming the device. Entries that were previously being
read as allow-all get a distinct message calling that out, because only those rows mean the network
was genuinely unrestricted for that period — a `…/24/8` row was merely wrong, not open.

*Why it reports and never repairs:* a stored entry is the admin's stated intent. Rewriting
`192.168.1.0/` to `192.168.1.0/24` guesses at that intent; deleting it locks the line out. Both
substitute our judgment for theirs without asking. Logging leaves the correction an explicit admin
action, which then passes through the strict validator. A failed audit is a `warn` and returns
`[]` — it must not stop boot, and it covers the un-migrated (`42P01`) case for free.

**Rejected:** (a) fixing only the trailing-slash case with a `bitsRaw !== ""` guard — smallest
diff, but leaves the `…/24/8` and `…/ 24` coercions and leaves two separate implementations of the
prefix rules to drift. (b) Keeping `Number()` and adding `Number.isSafeInteger` — still accepts
`" 24"` and `"+24"`, since the coercion is the defect, not the range check. (c) Trimming
whitespace instead of rejecting it — hides a typo and lets the stored string differ from what was
typed. (d) Auto-correcting or auto-deleting malformed rows at boot, per above. (e) A migration to
rewrite existing rows — same objection, and it would run unattended with no admin reviewing it.

**Touches:** `lib/ipMatch.ts` (rewrite of `matchesIp` + `isValidIpOrCidr` around new private
`parseEntry`), `lib/deviceIpAudit.ts` (new), `index.ts` (one `void auditStoredDeviceIps()` call).
No schema change, no migration, no API-contract change — `POST/PATCH /api/admin/devices` already
returned `400 invalid_allowed_ip`; it now does so for three more input forms.

**Verification:** `pnpm exec tsc --noEmit` clean. `pnpm run test` **221 passed / 12 skipped, 21
files** (was 209/12 across 20). `ip-match.test.ts` extended from 25 → 28 tests: the two `KNOWN GAP`
tests inverted to `KNOWN GAP CLOSED`, plus one assertion per rejected form (trailing slash, double
slash, whitespace inside/leading/trailing, negative, signed, out-of-range v4 and v6, non-numeric,
non-integer, hex, leading zero, missing address, exponent), a surrounding-whitespace test, and a
test asserting deliberate `/0` still works. `device-ip-audit.test.ts` (new, 9 tests) covers the
classification and that the audit never calls `db.update`/`db.delete`. Existing `device-guard.test.ts`
and `device-store.test.ts` pass **unmodified**. Mutation-checked three ways: restoring `Number()`
parsing fails 3 tests, allowing multiple slashes fails 1, allowing whitespace fails 1. **Git:**
uncommitted (commit-only-when-asked).

---

## 2026-08-30 — Admin device list flags stored `allowed_ip` values the validator rejects (Module 10.2)

**Context:** the strict validator above stops *new* malformed entries at save time, and the boot
audit logs *existing* ones. But the boot log is only visible to whoever reads the server journal.
An admin looking at Access Control → Devices & IP Allow-list sees `192.168.1.0/` rendered as
ordinary text, indistinguishable from a working rule, with no hint that the row now matches nothing.
That row is the one most likely to be mistaken for working protection, so it is the one that needs
to be visible in the place an admin actually looks.

**Decision:** `GET /api/admin/devices` returns an additive per-row boolean `allowedIpValid`,
computed server-side by the same `isValidIpOrCidr` the POST/PATCH handlers use. The admin page
renders a red `⚠ Invalid IP entry — review and correct` badge next to the address when — and only
when — that field is literally `false`.

*Why the flag is computed server-side:* the frontend has no access to the server's validator.
`lib/shared/` holds a single `stageOrder.ts` with no `package.json`, and feeder-scanner's only
workspace dependency is `@workspace/api-client-react`. So the badge either asks the server or
reimplements the rules. Asking the server keeps exactly one implementation of the prefix rules,
which is the whole point of the Issue-1 rewrite — validation and matching diverging is *how* the
trailing-slash hole existed.

*Why the check is `d.allowedIpValid === false` and not `!d.allowedIpValid`:* the field is optional
on the client type, because an admin SPA served from a cached older bundle (or pointed at an older
server) will get rows without it. `undefined` means "not reported" and must render no badge;
`!undefined` would paint every row red and teach admins to ignore the badge.

*Why display-only:* same reasoning as the boot audit — the stored value is returned byte-for-byte
as stored and nothing rewrites or hides it. Correcting it stays an explicit admin edit, which then
goes through the strict validator. A read path that repairs rows would mean the fix happens
whenever someone happens to open a page, with no record of what the value used to be.

**Rejected:** (a) porting `isValidIpOrCidr` into the frontend — no server round-trip needed, but it
recreates the two-implementations-of-one-rule structure that Issue 1 just removed, and the copy
would drift silently because nothing fails when it does. (b) Extracting the validator into a new
shared workspace package — correct in principle, but it means a new package, build wiring, and a
bundling path for a single 40-line pure function used by one page; the server already answers this
question on a request the page is making anyway. (c) Surfacing the boot-audit results through an
admin endpoint instead — the audit is a point-in-time boot snapshot, so it would go stale the
moment a device is edited, and it would report rows the current list no longer contains. (d) Auto-
correcting the value on read, or hiding invalid rows from the list — hiding is worse than showing:
an admin would conclude the rule was deleted.

**Touches:** `artifacts/api-server/src/routes/admin.ts` (GET `/devices` maps rows through
`isValidIpOrCidr`), `artifacts/feeder-scanner/src/admin/api.ts` (`Device.allowedIpValid?: boolean`,
documented so `undefined` is not invalid), `artifacts/feeder-scanner/src/admin/pages/AccessControl.tsx`
(badge). No schema change, no migration; the field is additive so an older client ignoring it is
unaffected.

**Verification:** api-server `pnpm exec tsc --noEmit` exit 0; feeder-scanner `pnpm run typecheck`
exit 0. Full api-server suite **227 passed / 12 skipped, 22 files** (was 221/12 across 21). New
`admin-devices-ip-flag.test.ts` (6 tests): a stored `192.168.1.0/` reports `allowedIpValid: false`
with `allowedIp` returned unchanged and no `db.update` call; `192.168.10.0/24` and `192.168.10.108`
report `true`; a mixed list is classified per row rather than all-or-nothing; a deliberate
`0.0.0.0/0` reports `true` (the badge must not flag a real admin choice); re-saving the same
malformed value is still rejected `400 invalid_allowed_ip`, so the badge cannot be cleared by a
no-op re-save; saving a valid replacement succeeds and the row then reports `true`. Mutation-checked:
dropping the `allowedIpValid` mapping from the route fails 5 of the 6. **Git:** uncommitted
(commit-only-when-asked).

---

## 2026-08-30 — CORS: same-origin + boot-derived origins, and a 403 instead of a bare 500 (Module 10.5)

**Context:** `ALLOWED_ORIGINS` was the *only* source of accepted origins. It is a static list of
`scheme://host:port` strings in `.env`, so when the appliance's LAN IP changed, the browser began
sending `Origin: http://<new-ip>:4000`, which matched nothing, and the CORS callback **threw**. The
error handler turned that into `500 {"error":"Internal Server Error"}` — including on `/assets/*`,
which blanks the SPA. Vite tags built assets `crossorigin`, so the browser sends `Origin` even
same-origin, which is why *asset* requests were affected at all. The failure was repeatedly
misdiagnosed as a broken build; see the ALLOWED_ORIGINS-IP-drift note. Reproduced before changing
anything: with `ALLOWED_ORIGINS=http://192.168.1.108:4000` and `NODE_ENV=production`, a request with
`Host: 192.168.3.189:4000` / `Origin: http://192.168.3.189:4000` returned **500** — identical to a
genuinely foreign origin, so neither the admin nor the console could tell them apart.

**Decision (chosen by the user over two alternatives):** a new `lib/allowedOrigins.ts` holds one
decision function, and `app.ts` calls it. Three additive allow paths on top of the existing list:

1. **Same-origin** — allow when the Origin's `host:port` authority equals the request's own `Host`
   header. This is same-origin *by definition*: a page can only carry `Origin: X` if it was served
   from X, so `Origin == Host` cannot have come from an attacker's page. This is the path that
   self-heals an IP change, with no restart and no admin action.
2. **Boot-derived interface origins** — the server's own non-virtual addresses read once from
   `os.networkInterfaces()`, paired with its own `PORT` and scheme. Covers a caller that reaches the
   box by an address the `Host` header no longer reflects (proxy rewrote it).
3. `ALLOWED_ORIGINS` unchanged, still the way to add anything else (dev's `localhost:5173`).

Rejection is now **`403 {error:"cors_origin_rejected", origin, message}`**, a `warn` log with the
origin/host/path, and a `SECURITY_ORIGIN_REJECTED` audit event. Echoing the origin back leaks
nothing — the caller sent it.

*Why this does not weaken security:* the host match adds no origin that a cross-site attacker can
produce. Deliberately still rejected, and tested: a foreign site; the server's own address on a
**different port** (`:5173` → `:4000` is genuinely cross-origin and stays on the explicit list); a
lookalike host, since the comparison is exact equality on the parsed authority, not a substring or
suffix test; and any `Origin` that is not a bare `http(s)://host[:port]`. That last guard matters
concretely: `http://user:pw@192.168.3.189:4000` parses to host `192.168.3.189:4000`, so without
rejecting userinfo/query/fragment a crafted value would satisfy the host match. Virtual interfaces
(`docker*`, `br-*`, `veth*`, `virbr*`, `vmnet*`, `tun*`, `tap*`) are excluded from derivation — this
box has `docker0` at `172.17.0.1` and a bridge at `172.18.0.1`, which are not its LAN identity.
IPv6 link-local (`fe80::`) is skipped because a browser cannot send it without a zone index.

*Why 403 and not 500:* a 500 says "the server is broken" and, on an asset request, produces a blank
page with nothing actionable. A 403 naming the origin is what lets an admin fix it from the browser
console alone. The status also correctly describes what happened — the request was understood and
refused.

**Rejected:** (a) an admin-editable allow-list column on `security_settings` (the Module 10.5 audit
pattern) — needs a schema addition, migration, and UI, and critically it does **not** self-heal: an
admin would have to log in to fix it, using the very SPA that the failure blanks. (b) Boot interface
derivation only, with no host match — smaller, but it only heals after a restart, and it does
nothing for an address the box acquires later. (c) Reflecting whatever `Origin` arrives (`origin:
true`) — that is what actually removes the protection, and would make the credentialed-cookie
surface world-writable. (d) Widening the list with a wildcard/regex such as `http://192.168.*` — a
whole-subnet grant, and it still breaks when the site renumbers to a different subnet. (e) Keeping
the throw and special-casing it in the error handler — same behaviour, but the reason for the 403
would live one middleware away from the decision that caused it.

**Touches:** `lib/allowedOrigins.ts` (new — `originAuthority`, `deriveLocalOrigins`, `decideOrigin`,
all pure and unit-testable), `app.ts` (CORS middleware now decides then either answers 403 or hands
to `cors()`; removed the two now-dead `localhost*Pattern` constants that nothing referenced),
`lib/auditLogger.ts` (`SECURITY_ORIGIN_REJECTED` added to the event union). No schema change, no
`.env` change required — an existing `ALLOWED_ORIGINS` keeps working exactly as before.

**Verification:** `pnpm exec tsc --noEmit` exit 0. Full suite **256 passed / 12 skipped, 24 files**
(was 227/12 across 22). `allowed-origins.test.ts` (new, 20 tests) covers the decision function
directly: the drift case allowed as `same-origin`; IPv6 and hostname same-origin; different port and
different scheme rejected; `no-origin`, `configured`, `local-interface`, `development` reasons; and
the rejection set above. `cors-origin.test.ts` (new, 9 tests) drives real HTTP through the app with a
deliberately stale `ALLOWED_ORIGINS` and `NODE_ENV=production`: the drifted same-origin request is
**200** where it used to be 500; a foreign origin is **403** with the code, the echoed origin, and no
`Access-Control-Allow-Origin` header; the rejection is audited; it applies to a non-`/api`
`/assets/*` path and to a preflight; and an allowed cross-origin caller still receives working
`Allow-Origin`/`Allow-Credentials`/`Allow-Methods`/`Allow-Headers`. Mutation-checked four ways:
removing the host match fails 3 tests (the drift regression returns), relaxing the host comparison to
`includes` fails 1, removing the userinfo/query/fragment guard fails 1, removing the virtual-interface
filter fails 1. Each restored and re-verified green. **Not verified:** live browser behaviour after
an actual IP change on the appliance — that needs a restart on the box and is the user's to confirm.
**Git:** uncommitted (commit-only-when-asked).

---

## 2026-08-30 — DB-password rotation stays deferred; the actual manual process, on the record (Module 10.3)

**Context:** Module 10.3 (security settings / lockdown) was landed on 2026-08-23, but its
DB-password-rotation sub-item was explicitly deferred at that time ("DB-password rotation (10.3) =
deferred entirely, not modelled" — see 2026-08-23 Module 10 entry, decision #4). This entry is
**docs only, no code**, per the instruction to *not* implement rotation now. Its purpose is to
record three things the deferral has so far left implicit: what the current process actually is,
what the blocking design question is, and where the marker should live.

**Decision:** rotation remains out of scope. No schema, no key-management surface, no endpoint, no
UI. What changes here is only that the deferral is now documented against the real mechanism rather
than as an abstract "later".

*The actual current process (verified in the deploy tooling, not assumed):*
- At deploy, `scripts/deploy-client.sh` generates the DB password **once** — `DB_PASS=$(openssl
  rand -hex 24)` (`:54`) — sets it on the Postgres role with `ALTER ROLE "$DB_USER" PASSWORD
  '$DB_PASS'` (`:102`), and writes it **in plaintext** into `DATABASE_URL` inside `.env`, created
  under `umask 077` and never echoed (`:108–109`).
- Updates never touch it: `update-client-v2.4.0.sh` reads the existing `.env` (`set -a; . .env`),
  re-`chmod 600`s it (`:104`), and preserves every secret. Nothing re-rolls the password.
- So there is **no rotation mechanism at all**. To rotate today an operator must, by hand and with
  the API stopped: `ALTER ROLE smtverify PASSWORD '<new>'` in psql, edit `DATABASE_URL` in
  `$APP_DIR/.env`, then restart the service. The password that `openssl rand` produced at first
  deploy otherwise lives unchanged for the life of the install.

*The blocking open question (flagged, deliberately NOT answered here):* any automated rotation that
also wanted to store the credential **encrypted** rather than as today's plaintext `DATABASE_URL`
needs an encryption key, and **that key cannot live in the database it protects, nor in the same
`.env` that already holds the plaintext URL** — either placement means anything that can read the
ciphertext can also read the key, so the encryption buys nothing. Resolving where the key lives
(OS keyring, a TPM/secure element, an operator-entered passphrase at service start, or an external
secrets manager) is the actual design decision this deferral is parked on. It is out of scope until
someone chooses one; recording the constraint is what stops a future implementation from quietly
putting the key next to the data.

**Spec marker — could not be applied as written:** the brief asked to mark Module 10.3 "Deferred —
see decision.md 2026-08-23" in `changeover-handover-implementation-spec.md`. **That file does not
exist** anywhere in the repo, the working tree, or the sibling backup — the only spec-shaped
document tracked is this decision log (a `MASTER_IMPLEMENTATION_PLAN_V2.md` exists only under the
`SMTVerification-backup-20260601/` snapshot, not in this repo). Rather than fabricate a spec file to
carry a one-line marker, the deferral is recorded here, cross-linked to the 2026-08-23 entry that
first made the call. If the intended spec lives outside this repo, the marker belongs there and this
entry is the text to point it at.

**Update (2026-08-30, same day):** the spec was supplied and now lives in the repo at
`.dev-docs/changeover-handover-implementation-spec.md` (dev-only, alongside this log). It carries the
marker this entry could not previously place: Module 10.3 is struck through and annotated
`DEFERRED, see status note below` with the full deferral rationale inline, and a new §10.6 "As-Built
Notes" records the Tier-1 fixes (Issues 1–4). The "That file does not exist" statement above was true
when written; it no longer is. The document was saved verbatim as provided — not authored here — so
it is not a fabricated spec, and the decision log remains the primary record for the *reasoning*.

**Rejected:** (a) implementing rotation now — explicitly out of scope, and it cannot be done
responsibly before the key-location question is answered. (b) Creating
`changeover-handover-implementation-spec.md` just to hold the marker — that invents a document that
was never part of the project; a decision log entry is the honest place for a decision. (c) Moving
the DB password out of plaintext `.env` as a "small" hardening step now — that is the very change
that trips the key-location question, so doing it without answering that question would either
re-encode the same exposure or hide the key somewhere worse.

**Touches:** `.dev-docs/decision.md` and (per the same-day update) the newly-saved
`.dev-docs/changeover-handover-implementation-spec.md`. No code, no schema, no scripts, no tests.

**Verification:** none applicable — documentation change. Claims about the current process were
checked against `scripts/deploy-client.sh` (`:54`, `:102`, `:108–109`) and `update-client-v2.4.0.sh`
(`:78–104`) rather than recalled. The saved spec was confirmed to be a verbatim byte-for-byte copy of
the text provided (609 lines) and to contain the §10.3 deferred marker and §10.6 As-Built Notes.
**Git:** uncommitted (commit-only-when-asked).

---

## 2026-08-30 — `failedAttemptThreshold` now actually governs login lockout (Module 10.5, Item 1)

**Context:** The Access Control dashboard let an admin set `failedAttemptThreshold`, and it
persisted to `security_settings` (`lib/db/src/schema/devices.ts:46`, PATCH at
`routes/admin.ts:558-561`). But enforcement lived in `lib/lockoutStore.ts`, whose per-bucket
`CONFIG` hard-coded `maxAttempts` (`user-login: 5`, `admin-login: 3`). The persisted value was read
nowhere in the lockout/auth path — so changing it in the UI saved successfully and silently did
nothing. Verified before changing: grep for `failedAttemptThreshold` showed it referenced only in
the schema default, `DEFAULT_SETTINGS` (`deviceStore.ts:102`), and the admin PATCH — never in
`lockoutStore.ts` or `auth.ts`.

**Decision & why:**
1. **Inject the threshold as an optional argument to `recordFailure(bucket, key, maxAttemptsOverride?)`
   rather than making the store read settings itself.** `lockoutStore.ts` stays synchronous and free
   of a dependency on `deviceStore` (which would be a new module cycle and would force *every* caller
   — admin-login, password-change — to become async). The login handler already had cheap access to
   the cached settings, so it passes the value in. This directly answers the brief's point 4 (no
   surprise async cascade): the two lockout functions keep their existing sync signatures; only
   `recordFailure` gained a trailing optional param, so no existing caller breaks.
2. **Read the value from the existing cached `getSecuritySettings()`** (`deviceStore.ts:110`,
   `CACHE_TTL_MS`-cached, invalidated by `invalidateSecuritySettingsCache()` on admin save). One
   `await getSecuritySettings()` added to the `/auth/login` handler (`routes/auth.ts`), reusing the
   same cache the device guard and session-TTL logic already hit — no new per-attempt DB round-trip.
3. **Scope the setting to the `user-login` bucket only.** The single UI/schema field maps cleanly to
   operator/QA/supervisor login. `admin-login` (3 attempts / 30-min) and `password-change` (3/hour)
   keep their stricter, deliberate PRD defaults — the one generic dashboard field should not silently
   *weaken* the admin-portal lockout from 3 to whatever an operator threshold is set to. At the
   default (5) behaviour is byte-identical to before. **This is a judgment call the brief left open;
   flagged for the user — trivial to extend to `admin-login` if that is wanted.**
4. **Fallback = the bucket default (5).** An absent or invalid override (`0`, negative, non-integer)
   falls back to `cfg.maxAttempts`, and `getSecuritySettings()` itself returns `DEFAULT_SETTINGS`
   (threshold 5) when no row exists — so a fresh install before first save locks out at 5 exactly as
   today. A threshold of 0 can therefore never disable lockout entirely.

**Rejected alternatives:** (a) Making `lockoutStore` import `getSecuritySettings` and turn async —
introduces a `lockoutStore → deviceStore` dependency and makes all three buckets' `recordFailure`
async, rippling into `admin.ts` and the password-change path for no benefit. (b) Applying the setting
to `admin-login` too — silently relaxes the admin portal's stricter lockout via a generically-labelled
field; rejected as a security regression by default. (c) Adding separate admin/duration settings
columns — a schema migration for scope the single existing field already covers; out of scope for a
"wire up the dead setting" fix. (d) Reading settings inside `checkLockout` — unnecessary; only
`recordFailure` uses the threshold (the trip comparison), `checkLockout` only reads `lockedUntil`.

**Touches:** `artifacts/api-server/src/lib/lockoutStore.ts` (optional `maxAttemptsOverride` param +
guarded use), `artifacts/api-server/src/routes/auth.ts` (fetch cached settings, pass threshold at both
`recordFailure("user-login", …)` sites), `artifacts/api-server/src/lib/__tests__/lockoutStore.test.ts`
(+4 unit tests), `artifacts/api-server/src/__tests__/threshold-lockout.test.ts` (new HTTP e2e). No
schema change. `admin.ts` / password-change path untouched.

**Verification:** `pnpm exec tsc --noEmit` clean. New unit tests prove a threshold of 3 trips at
exactly 3 (not 5), a threshold of 8 does not trip at 5, and invalid/absent overrides fall back to 5.
New HTTP test drives `/api/auth/login` with `getSecuritySettings` mocked to 3 → the 4th attempt is
`429 rate_limit_login`; mocked to 8 → the 6th attempt is still `401`, proving the old hard-coded 5 no
longer applies. Full suite: **262 passed / 12 skipped (25 files)**, up from 256/24. **Git:**
uncommitted (commit-only-when-asked).

---

## 2026-08-30 — Backup hardening: retention floor + off-disk enforcement + audit trail (Module 12, Item 2)

**Context:** `services/backup-service.ts` had two latent data-loss risks and a compliance gap, all
verified against the live code before changing:
- **Bug A (retention floor):** `pruneOldBackups()` deleted *every* `backup-*.sql` older than
  `BACKUP_RETENTION_DAYS` by mtime with no floor. Set retention low (or let a backup age out) and the
  prune could delete the only restorable snapshot — directly violating spec §12.2 ("Purge logic never
  deletes the single most recent successful backup").
- **Bug B (same-disk default):** `backupDir()` fell back to `path.resolve(process.cwd(), "backups")`
  when `BACKUP_DIR` was unset — i.e. `./backups`, on the *same physical disk* as the live DB. Spec
  §12.1 requires backups to live off-disk; a silent same-disk default protects against corruption but
  not disk failure, which is the whole point of a backup.
- **Gap (§12.3):** backup runs were recorded only in `backup_runs`; nothing fed the HMAC-chained
  security audit log, unlike every other admin-significant action.

**Decision & why:**
1. **Retention floor sourced from the DB, not the filesystem.** `pruneOldBackups()` now queries
   `backup_runs` for the most-recent `status='success'` row (`ORDER BY finished_at DESC LIMIT 1`) and
   never unlinks that `file_path`, regardless of age or retention math. The authoritative "newest good
   backup" is the DB record, not "newest file by mtime" (a half-written or failed dump file could be
   newer on disk). If that query *fails*, prune aborts entirely rather than risk deleting the last
   snapshot — fail-safe toward keeping data.
2. **No implicit backup directory.** `backupDir()` now throws when `BACKUP_DIR` is unset/blank. The
   `./backups` fallback is gone.
3. **Startup off-disk guard, fail-soft on the scheduler.** New `verifyBackupStorage()` resolves the
   Postgres data directory via `SHOW data_directory` and compares `st_dev` of `BACKUP_DIR` vs the data
   dir. Same device → refuse to schedule backups (loud `error` log). `admin-background-jobs.ts` gates
   `scheduleNextBackup()` on this check: a misconfig disables *only* the backup job — metrics, db-size
   sampling, and the whole API keep running. Chosen fail-**soft** (skip scheduling) over fail-**hard**
   (`process.exit`) deliberately: bricking a running production MES because backups are misconfigured
   is a worse outcome than backups being off with a screaming log. When the DB is remote or
   `data_directory` is unreadable (privilege), the disk is treated as different (safe) with an info log.
4. **`BACKUP_ALLOW_SAME_DISK=true` escape hatch.** Single-disk clients (the common on-prem case) can
   set this to run backups on the same disk; it downgrades the block to a `warn`, never silent.
5. **Audit trail (§12.3).** Added `BACKUP_STARTED` / `BACKUP_SUCCEEDED` / `BACKUP_FAILED` /
   `BACKUP_PRUNED` to the `AuditEvent` union and wired `auditLog()` into `runBackupNow` (start +
   terminal state, `operatorId = triggeredBy` so manual vs scheduled is distinguishable) and into each
   prune deletion. Reused the existing chained `auditLog()` (not `AuditService.recordAuditLog`, which
   inserts un-chained rows) so backup events join the tamper-evident chain.
6. **deploy-client.sh.** Left `BACKUP_DIR=/var/backups/$DB_NAME` (single-disk clients) but added
   `BACKUP_ALLOW_SAME_DISK=true` with an inline comment + handover note instructing the operator to
   mount a second disk / NAS, repoint `BACKUP_DIR`, and delete the override. Without this the new guard
   would silently disable the client's nightly backup on first deploy.

**Rejected alternatives:** (a) "Newest file by mtime" as the protected snapshot — a failed/partial
dump can have the newest mtime; the DB success record is authoritative. (b) `process.exit` on
misconfig — unacceptable blast radius for a production line tool; fail-soft + loud log instead.
(c) `AuditService.recordAuditLog` for backup events — writes rows with no `chain_hash`, which the
verifier skips; using chained `auditLog()` keeps backups inside the integrity chain. (d) Adding the
full §12.1/§12.2 admin-configurable schedule/retention schema (frequency enums, weekly/monthly tiers,
encryption flag) — out of scope for "fix the two data-loss bugs + audit gap"; deferred. (e) A hard
same-disk block with no override — would break every legitimate single-disk on-prem client on deploy.

**Touches:** `artifacts/api-server/src/services/backup-service.ts` (fail-loud `backupDir`, new
`verifyBackupStorage`, `dbDataDirectory`, prune floor + per-deletion audit, run start/terminal audit,
`pruneOldBackups` exported for tests), `artifacts/api-server/src/services/admin-background-jobs.ts`
(gate scheduler on `verifyBackupStorage`), `artifacts/api-server/src/lib/auditLogger.ts` (+4 backup
`AuditEvent`s), `scripts/deploy-client.sh` (off-disk comment + `BACKUP_ALLOW_SAME_DISK=true` + handover
note), `artifacts/api-server/src/services/__tests__/backup-service.test.ts` (new, 10 tests). No schema
change (`backup_runs` already had every column used).

**Verification:** `pnpm exec tsc --noEmit` clean. 10 new tests: prune keeps the protected newest
success while deleting stale files, audit-logs each deletion, no-ops on `retentionDays<=0`, aborts on
DB-read failure; `verifyBackupStorage` returns `ok:false` for unset `BACKUP_DIR` and for same-disk
without override, `ok:true` for same-disk *with* override (warns), for a remote/unreadable data dir,
and for a non-visible data dir. Full suite: **272 passed / 12 skipped (26 files)**, up from 262/12.
**Git:** uncommitted (commit-only-when-asked).


---

## 2026-08-30 — Handover converged onto the live session model + explicit Accept/Reject

**Context:** Operator handover was split across two disjoint session models and therefore
never actually worked end-to-end. The sender's modal (`HandoverModal.tsx`) posts to
`POST /api/sessions/:sessionId/handover`, which writes a co-owner row into
`changeover_operators` keyed on the **legacy integer** `sessionsTable`. The recipient's
dashboard banner polls `GET /api/verification/handover/pending`, which read
`session_handovers` keyed on the **text-id** `changeover_sessions` (`SMT_YYYYMMDD_NNNNNN`).
Verified against the live DB before touching anything: `sessions` = 36 rows,
`changeover_operators` = 38 rows (the live model); `changeover_sessions` = 0 rows,
`session_handovers` = 0 rows (dead). Two concrete defects followed:
**(D1)** a handover produced no banner for the recipient — the pending query could never
match, because nothing writes `session_handovers`; and **(D2)** there was no accept step at
all: the recipient silently gained full session access the instant the sender submitted,
since the inserted `changeover_operators` row is exactly what every ownership filter reads.
So the "Accept / Reject" buttons in the UI were decoration over endpoints operating on an
empty table.

The two judgment calls here were not specified by the brief, so they went through the
mandatory quiz-gate. Answers: **merge target = converge on the live model** (not the reverse,
and not a sync layer), and **accept step = explicit Accept/Reject** (recipient must act before
gaining access).

**Decisions & why:**

1. **`changeover_operators` is the single handover record; `session_handovers` is dead.**
   It is already the access-control backbone — read by `assertOwnership`, `GET /sessions`,
   `GET /sessions/latest`, `GET /sessions/:id`, the handover-initiate authz check, and the
   verification listing subquery. Making the *banner* read the same table it already writes
   removes the split-brain entirely rather than bridging it. No new table, no migration of
   live rows.

2. **A `status` column on `changeover_operators` (`accepted | pending | rejected`) is what
   gates access — not the presence of a row.** Additive columns only:
   `status text NOT NULL DEFAULT 'accepted'`, `from_operator_id uuid`, `notes text`,
   `accepted_at timestamp`. Defaulting to `'accepted'` means all 38 existing rows keep the
   access they already had — the change is a no-op for current sessions. Applied to the dev
   DB with an idempotent `ADD COLUMN IF NOT EXISTS` block in
   `lib/db/src/create-changeover-operators-table.ts` so a later `drizzle-kit push` sees no
   diff (push needs an interactive TTY against the drifted dev DB).

3. **Every ownership read now requires `status = 'accepted'`.** Six sites: `assertOwnership`
   (`sessions.ts`), `GET /sessions`, `GET /sessions/latest`, `GET /sessions/:id` membership,
   the handover-initiate authz check, and the `verification.ts` listing subquery. This is
   what makes "pending" mean something — a handed-over-but-unaccepted operator sees the
   session in their banner and *nowhere else*. Gating the initiate check too means a pending
   recipient cannot re-hand a session they have not yet taken responsibility for.

4. **Handover writes the recipient as `pending` with provenance; a supervisor recipient is
   written `accepted`.** The operator row carries `fromOperatorId` + `notes`, which is what
   the banner renders ("From: X · when · why") — so the incoming-handover list reads from the
   live session model instead of the unused `session_handovers`. `onConflictDoUpdate` on
   `(session_id, operator_id)` re-arms a fresh pending handover when the same operator was
   previously handed the session and rejected it; without it the unique index would silently
   swallow the retry. Supervisors are privileged and bypass the ownership filters anyway, so
   an Accept step for them would be a no-op prompt.

5. **`pending` / `accept` / `reject` were repointed in place — same URLs, same response
   shape.** `GET /verification/handover/pending` now joins `changeover_operators` →
   `sessions` → `users` (on `from_operator_id`) filtered to `operatorId = actor`,
   `status='pending'`, `role='handover'`, excluding soft-deleted sessions, and still returns
   `{ handovers, total }` with `initiatedAt` mapped from `added_at`. Accept flips the caller's
   row to `accepted` + stamps `accepted_at`; Reject flips it to `rejected`. Both are keyed on
   `(sessionId, actor.id)`, so the lookup *is* the authorization check — a non-recipient has
   no pending row and gets 404 rather than a separate 403 branch.

6. **Accept no longer mutates session status.** The old accept handler set
   `changeover_sessions.status = 'active_splicing'` and stamped `splicing_operator_id`. On the
   live model, session lifecycle (`active → pending_qa → qa_confirmed → …`) is orthogonal to
   co-ownership; forcing a session into a splicing state as a side effect of accepting custody
   would corrupt the QA flow. Reject likewise reverts nothing: the sender keeps their own
   `accepted` row, so the session simply stays with them.

7. **The orphan `POST /verification/handover/:sessionId` initiate endpoint was left in place,
   marked DEPRECATED.** It writes the dead model and has no callers (the UI uses
   `POST /api/sessions/:sessionId/handover`). Left as a 404-on-missing-session no-op rather
   than deleted, so any out-of-tree client fails cleanly instead of crashing; the comment says
   not to build on it.

8. **Frontend: types only.** `dashboard.tsx` had `id`/`sessionId` typed `string` (dead-model
   text ids); they are now `number`, `encodeURIComponent` was dropped from the accept/reject
   URLs, and the banner shows `Changeover #N` instead of `sessionId.slice(0, 8)…` (which
   would throw on a number). Accept also invalidates the sessions query, since gaining access
   changes the scoped list.

**Rejected alternatives:** (a) Converge the other way — move ownership onto
`changeover_sessions` / `session_handovers`. Rejected: it would migrate 36 live sessions +
38 co-owner rows onto a 0-row model and rewrite six working ownership filters, all to adopt
the model nothing writes. (b) A sync layer keeping both tables in step. Rejected: doubles the
write path and preserves the split-brain as permanent complexity. (c) Auto-accept (row appears,
access granted, banner is informational). Rejected at the quiz-gate — the user chose explicit
Accept/Reject; on an MES the point of a shift handover is a recorded transfer of
responsibility, and silent access is exactly defect D2. (d) A separate `handover_status` table
instead of a column. Rejected: one nullable column set on a row that already exists beats a
join. (e) Deleting `session_handovers` / the orphan initiate route. Rejected as out of scope
for this item — flagged, not removed. (f) Deriving pending state from `role='handover' AND
accepted_at IS NULL`. Rejected: it cannot represent `rejected`, so a rejected handover would
be indistinguishable from a fresh one.

**Touches:** `lib/db/src/schema/sessions.ts` (+4 columns on `changeoverOperatorsTable`),
`lib/db/src/create-changeover-operators-table.ts` (idempotent `ADD COLUMN IF NOT EXISTS`
block), `artifacts/api-server/src/routes/sessions.ts` (pending+provenance insert with
`onConflictDoUpdate`, supervisor inserted accepted; `status='accepted'` added to four
ownership reads + the initiate authz check), `artifacts/api-server/src/routes/verification.ts`
(listing subquery gated; `pending`/`accept`/`reject` rewritten onto the live model; orphan
initiate marked deprecated), `artifacts/feeder-scanner/src/pages/dashboard.tsx` (numeric ids,
banner label, query invalidation), `artifacts/api-server/src/__tests__/integration/handover-accept.test.ts`
(new, 7 tests).

**Verification:** `pnpm run typecheck` clean across all 5 workspaces (the schema change
surfaced 21 type errors at the six call sites first — a useful check that no ownership read
was missed). New integration test asserts the full chain: B has no access → A hands over → B
sees it pending with `fromOperatorName`/`notes` → B still 403 and the session is absent from
B's scoped list → B accepts → B has access and the pending list empties → double-accept 404s
→ reject leaves B without access → a rejected handover can be re-armed → a non-recipient
cannot accept. Ran against a real schema in a scratch DB (`smtverification_test`, created
locally and `drizzle-kit push`ed; the dev DB was not used): **288 passed / 4 skipped** with
`DATABASE_URL_TEST` set. Default suite (integration gated off): **273 passed / 19 skipped
(27 files)**, plus feeder-scanner **25 passed**.
**Git:** uncommitted (commit-only-when-asked).

---

## 2026-08-30 — Spec reconciled with as-built: Module 1.3 superseded, Module 4 amended

**Context:** The implementation spec (`.dev-docs/changeover-handover-implementation-spec.md`) is
written to be handed to a developer or pasted into an AI assistant *as instructions*. Two of its
sections describe behaviour that was deliberately never built, so anyone (human or model) picking
it up would re-implement removed features and contradict the shipped system:

- **Module 1.3 "Skip-BOM Approval Gate"** still specifies a QA-or-Supervisor approver record
  (`approver_role`/`approver_id`/`approval_remarks`) that must **block changeover progression**.
  That entire workflow was removed on 2026-08-26 in favour of the supervisor-only *Trial Session*
  model (verified in code: `sessions.ts` returns
  `403 "Only a supervisor can start a trial (skip-BOM) changeover"`, and the approver columns are
  written with `role: 'supervisor'`, name = creator, remarks `NULL` — provenance, not approval).
  Module 1.2 also still asserted the blocking rule, and two other sections cross-referenced
  "Module 1.3 rules" as if the gate existed.
- **Module 4.3/4.4/4.5** specifies immediate ownership transfer plus a login popup and a
  supervisor+QA "Continue Changeover" gate. As of the Item 3 fix earlier today, transfer is
  two-phase (pending → Accept) and the popup/continuation gate do not exist — there is a dashboard
  banner with Accept/Reject.

**Decisions & why:**

1. **Mark 1.3 SUPERSEDED and keep the original text collapsed, rather than deleting it.** A
   status blockquote at the top states it was not built and points at the 2026-08-26 decision
   entry; the authoritative as-built behaviour (supervisor-only 403, no approval, provenance
   columns, operator-invisible, `bom_verification_skipped` as the trial marker) is written out
   above the original, which is folded into a `<details>` block labelled "not implemented". *Why
   keep it:* the spec is the requirements record — deleting a requirement erases the fact that it
   was considered and consciously dropped, which is what makes it get re-proposed. *Why collapse
   it:* leaving it inline as normal prose is what caused the problem, since the document reads as
   instructions.

2. **Fixed 1.2 and the two stale cross-references.** 1.2's "MUST require an approval before the
   changeover can proceed" now states the trial/supervisor-only rule with the superseded original
   noted parenthetically. Module 6.1's "Approval details (if BOM was skipped — Module 1.3)" became
   trial-session provenance; Module 11.5's "escalate per Module 1.3 rules" became "escalate to
   QA/Supervisor" (1.3 never contained escalation rules — it was a mis-reference).

3. **Module 4 gets an amendment subsection (4.8), not a rewrite.** Mirrors the existing
   `10.6 Amendment — As-Built Notes` convention already in this spec, so all as-built deltas read
   the same way: keep the original requirement text, append a dated amendment that names which
   sub-sections it refines and links the decision entry. 4.8 records the two-phase Accept model,
   that 4.4/4.5 (popup + supervisor/QA continuation gate) are not built, that dual visibility
   applies only post-Accept, and that the `changeover_sessions`/`session_handovers` pair and the
   deprecated initiate route must not be built on.

**Rejected alternatives:** (a) Delete Module 1.3 outright — loses the record that the approval gate
was requested and rejected, inviting its return. (b) Rewrite 1.3 in place as if the trial model had
always been the requirement — falsifies the requirements history and hides a deliberate scope
change from the client. (c) Put the as-built notes only in `decision.md` — the spec is what gets
pasted into an AI assistant; a correction nobody reads is not a correction. (d) A single global
"see decision.md for deviations" header — too coarse to prevent re-implementing a specific
blocking gate. (e) A new amendment section for Module 1 mirroring 10.6 — 1.3 is not a *refinement*
of the original, it is a replacement, so an inline status marker is the honest framing.

**Touches:** `.dev-docs/changeover-handover-implementation-spec.md` only — Module 1.2 (rule
restated), Module 1.3 (SUPERSEDED marker + as-built behaviour + original collapsed), Module 4.8
(new amendment subsection), Module 6.1 and Module 11.5 (stale 1.3 cross-references). **No code,
schema, or behaviour change** — documentation only, by design.

**Verification:** as-built claims checked against live code before writing (the supervisor-only
403 and the provenance-column insert in `sessions.ts`; the pending/accept/reject handlers in
`verification.ts`; the dashboard banner in `dashboard.tsx`). `grep` confirms no remaining
"Module 1.3" reference implies a live approval gate. No test or typecheck impact — docs are not
compiled; the suite is unchanged from the Item 3 entry above (273 passed / 19 skipped, 288/4 with
`DATABASE_URL_TEST`).
**Git:** uncommitted (commit-only-when-asked).

## 2026-08-31 — Module 13: session expiry → automatic redirect to the role-correct login

**Context:** When an access session expires (or is revoked), the client had no coherent story.
Only one of the three request wrappers handled 401 at all — `src/lib/api.ts` did
`window.location.assign("/login")` — and the app has three genuinely separate login surfaces
(Module 10.4): the shop-floor `/login` role picker, the store window at `STORE_ROUTE`, and the admin
portal at `ADMIN_ROUTE` (own `smt_admin_token`, rendered inline by `AdminGate`). So an expired
storekeeper or admin was thrown out of their own portal onto the operator login. The other ~113 raw
`fetch()` calls and the two background pollers (notifications 15 s, dashboard handover 30 s) had no
handling — an expired poll would 401 in a loop or throw into the console. There was also no
*proactive* path: `/auth/me` didn't expose the token expiry and `verifyAccessToken` discards `exp`,
and `POST /auth/refresh` — fully built (rotation + reuse/fingerprint detection) — was never called by
any client. Spec Module 13 requires this be "implemented once as a shared client-side
interceptor/guard, not re-implemented per dashboard."

**Decisions & why:**

1. **One reactive guard on the `window.fetch` patch in `main.tsx`, delegating to a framework-free
   `src/lib/session-guard.ts`.** The repo already patches `window.fetch` there to inject
   `X-Requested-With` for exactly this "no caller can forget" reason, so 401 handling rides the same
   seam and covers all three wrappers, every raw fetch, and both pollers at once. The patch only
   *observes* status and passes the response through untouched, so each caller still runs its own
   error handling. Quiz-gate answer #1.

2. **Route the redirect by pathname prefix, not a hardcoded `/login`.** `loginSurfaceForPath()` maps
   `STORE_ROUTE*→STORE_ROUTE`, `ADMIN_ROUTE*→ADMIN_ROUTE`, else `/login`. A full
   `window.location.assign` (not SPA nav) so every stale poller/timer/cached query is torn down —
   directly satisfies "should not silently retry forever." A module-level latch collapses a burst of
   simultaneously-failing requests into exactly one navigation.

3. **Exempt the credential-check and probe endpoints from the reactive redirect.** `login`,
   `verify-password`, `verify-override`, `change-password` all 401 on a *wrong password* — redirecting
   would bounce the user off the form. `auth/me` and `admin/auth/me` 401 normally when logged out (the
   React layer renders login inline) — redirecting would reload-loop. `auth/refresh` is owned by the
   proactive timer. Everything else `/api/*` → expired session → redirect.

4. **Proactive expiry via `expiresAt` from the server + silent refresh.** Added
   `accessTokenExpirySec()` (a separate read since `verifyAccessToken` drops `exp`), and `/auth/login`,
   `/auth/refresh`, `/auth/me` now return `expiresAt` in epoch **ms**. `AuthProvider` schedules a timer
   `REFRESH_LEAD_MS` (60 s) before expiry that calls `POST /auth/refresh`; success reschedules against
   the new deadline, failure runs the same redirect. The functional `setExpiresAt` only accepts an
   expiry that moved *forward* (guards against a same/earlier deadline giving `delay=0` and spinning);
   otherwise it falls back to `null` and lets the reactive guard be the net. Quiz-gate answer #2.

5. **The "Session expired — please log in again." notice survives the reload via
   `sessionStorage`.** The guard sets a one-shot flag; all three login screens read-and-clear it on
   mount (lazy `useState` initialiser, consumed once even under StrictMode) and show an amber banner.
   Spec (c): re-entering data after re-login is acceptable, a *silent* jump is not.

6. **`/auth/refresh` now re-applies the per-device TTL (Module 10.3).** Pre-existing latent bug:
   refresh re-signed with the default 30-min TTL, harmless only because no client ever called it. Now
   that the timer refreshes automatically, that would let a store/admin device silently escalate its
   session timeout past `security_settings` on every refresh. Reads `sessionTtlForDevice` the same way
   login does. In-scope because Module 13 is what first exercises the route.

**Rejected alternatives:** (a) Add 401 handling to each of the three wrappers — the exact
"fixed in one place, still broken in another" bug the spec names; leaves the 113 raw fetches and the
pollers uncovered. (b) A React error-boundary / interceptor inside the component tree — can't see
raw `fetch()` calls or background polls, and the admin sub-app has its own tree. (c) Clear the token
client-side on the timer instead of calling refresh — throws away the fully-built rotation plumbing
and forces a re-login every 30 min even for an active user. (d) Read the error *code* from the 401
body to decide expiry-vs-wrong-password — requires cloning every 401 response body; a static path
exemption list is synchronous and sufficient since the credential endpoints are a known small set.
(e) SPA navigation instead of full reload — leaves stale pollers and React-Query caches alive, which
is what "retry forever" warns against.

**Touches:** server — `lib/authTokens.ts` (`accessTokenExpirySec`), `routes/auth.ts` (`expiresAt` on
login/refresh/me, per-device TTL on refresh). client — new `lib/session-guard.ts`; `main.tsx`
(fetch-patch 401 hook); `lib/api.ts` (removed the hardcoded `/login` redirect — the guard owns it);
`context/auth-context.tsx` (capture `expiresAt`, silent-refresh timer, shared hint key);
`pages/login.tsx`, `store/StoreLogin.tsx`, `admin/pages/AdminLogin.tsx` (expiry notice). tests — new
`lib/__tests__/session-guard.test.ts` (15 tests: surface routing, exemptions, latch, notice) and 6
new cases in `auth-gates-l0.test.ts` (`accessTokenExpirySec` + `/auth/me` `expiresAt`).

**Verification:** `pnpm run typecheck` clean. api-server **277 passed / 19 skipped** (was 273/19 —
+6 Module 13 cases, and the L0 file's admin-me cases). feeder-scanner **40 passed** (was 25 — +15
session-guard). The two `DATABASE_URL_TEST`-gated integration files (`loginChangeoverFlow`,
`feederFlow`) fail on teardown with a pre-existing `login_events_user_id_fkey` violation
(`delete from users` while a `login_events` row references it) — confirmed present on stock `main`
with my changes stashed, so **not caused by this work**; flagged, not fixed. `handover-accept`
integration (7 tests) unaffected.
**Git:** uncommitted (commit-only-when-asked).

---

## 2026-08-31 — Module 14: notification bell scoped to the actor + per-user seen

**Context:** The header bell was fed by every local toast (both toast entry points called
`useNotificationBellStore.record()`), so scan results and other transient per-screen toasts polluted
a surface operators read as a durable, cross-device inbox. There was no server-side history, no
per-user unread state, and no way for one role's message to reach only that role. `GET
/api/notifications` existed but returned an unscoped global list with no seen flag.

**Decision & why:**
1. Server is the source of truth. The bell now reads `GET /api/notifications` (react-query, 15s
poll) and no longer records local toasts. Removed both `record()` writers (`use-notification.ts`,
`NotificationSystem.tsx`) and deleted the orphaned `useNotificationBellStore`. Scan toasts never
called `pushNotification`, so this alone stops them reaching the bell.
2. Per-user seen via a join table `notification_seen(notification_id, user_id, seen_at)` with a
unique `(notification_id, user_id)` index — NOT a single `seen_at` column on the row. A role-/global-
targeted row is seen by many users independently; one column cannot represent that. `GET` left-joins
the table for the caller and returns `seen: seenAt !== null`.
3. Visibility filter: a row is visible when un-targeted (global) OR `target_role = caller.role` OR
`target_user_id = caller.id`; supervisor and admin see everything (oversight → no WHERE fragment).
Implemented as `visibilityFilter()` returning a drizzle `SQL | undefined`.
4. `POST /notifications/seen { ids }` records seen rows for the caller, but first re-filters the ids
through the same visibility filter, so a client cannot mark another user's targeted row seen. Insert
is `onConflictDoNothing` (idempotent); history is never mutated or deleted. The bell marks the
currently-shown unread ids on open ("auto-clear on view").
5. Targeting is set at each `pushNotification` site via new optional `NotificationInput` fields
(`eventClass, targetRole, targetUserId, relatedEntityType, relatedEntityId, createdByUserId`), all
nullable. BOM events → `target_role: "qa"` (supervisor/admin covered by oversight); QA requests →
`qa`; QA results → `target_role: "operator"`; handover → `target_user_id` = recipient.
6. Admin broadcast: `POST /api/admin/notifications/broadcast` (admin-cookie + IP-guarded) writes one
`event_class: "broadcast"` row, either global (`targetRole: "all"` → un-targeted) or a single
validated role; audited as `NOTIFICATION_BROADCAST`.

**Rejected alternatives:**
(a) Single `seen_at` column on the notification row — cannot express per-user seen for shared
(role/global) rows; whoever opened the bell first would clear it for everyone.
(b) Keep the client bell store and just filter which toasts get recorded — leaves unread state
device-local and lost on reload, and still gives no cross-device/server history.
(c) Name→id lookup to target QA results at the one operator — legacy sessions store `operatorName`,
not a reliable userId; a fragile join. Chose `target_role: "operator"` (every operator on the line
sees it; supervisor/admin oversee). Tradeoff: not narrowed to a single operator, accepted for
reliability.
(d) A separate `target_roles` array for BOM (needs qa AND supervisor) — unnecessary: the
supervisor/admin oversight rule already covers supervisor, so a single `target_role` column suffices.

**Touches:** db — `schema/notifications.ts` (6 nullable cols + 2 indexes on `notifications`; new
`notification_seen` table + unique/user indexes); new idempotent migration
`add-notification-targeting.ts`. server — `lib/notify.ts` (extend `NotificationInput` + insert);
`routes/notifications.ts` (rewrite: `visibilityFilter`, scoped GET with per-user seen join, `POST
/seen`); `routes/{bom,sessions,verification}.ts` (retarget/classify existing `pushNotification`
calls); `routes/admin.ts` (broadcast route); `lib/auditLogger.ts` (`NOTIFICATION_BROADCAST` event).
client — `components/NotificationBell.tsx` (server-backed, mark-seen-on-open, no clear-all);
`components/NotificationSystem.tsx` + `hooks/use-notification.ts` (drop bell-store `record()`);
deleted `store/useNotificationBellStore.ts`. tests — new `admin-notification-broadcast.test.ts` (6)
and `integration/notification-scope.test.ts` (7, `DATABASE_URL_TEST`-gated).

**Verification:** `pnpm run typecheck` clean. api-server default suite (integration off) **283 passed
/ 19 skipped** (was 277 — +6 broadcast cases). feeder-scanner **40 passed** (bell rewrite + store
deletion broke no tests; nothing referenced the deleted store). With `DATABASE_URL_TEST` set against
a fresh `smtverification_test` (schema `drizzle-kit push`ed) the new `notification-scope` integration
passed **7/7** (operator/qa/supervisor visibility matrix; per-user seen isolation A vs B;
cannot-mark-invisible → `marked: 0`; idempotent re-mark). Full DB-backed run: **304 passed / 1 failed
/ 4 skipped** — the single failure is `feederFlow` returning 401 mid-scan on a bare scratch DB (no
seed/security_settings); confirmed pre-existing by stashing the scan-path changes and re-running
(identical 401), so **not caused by this work**. Scratch DB dropped after the run.
**Git:** uncommitted (commit-only-when-asked).

## 2026-08-31 — Module 15: session final-report PDF archived to a fixed filesystem root

**Context:** Every session final report is generated on demand and streamed straight to the operator
(`doc.pipe(res)` in `routes/sessions.ts` `/sessions/:id/report/pdf`) — nothing was ever persisted, so
there was no server-side record of what was delivered and no way to re-obtain a past report without
re-rendering (and a re-render is not guaranteed byte-identical as upstream data drifts). Module 12
already established the "fixed off-disk storage root + fail-loud env var + same-disk check + DB record
row" pattern for backups; Module 15 applies the same shape to reports, but softer (reports are not DR
snapshots).

**Decision & why:**
1. **Tee the exact stream, don't re-render.** The archive is the *same* PDFKit output the operator
downloaded: `doc.pipe(res)` **and** `doc.pipe(archive.stream)`. Byte-identical by construction, no
second generator to drift, and the sha256 we record is the checksum of precisely what was served.
2. **One canonical archive per session, deduped.** Recorded per `(report_type, related_entity_id)`
with a unique index; `beginReportArchive` short-circuits to `null` if the entity is already archived,
so re-downloads never pile up duplicate files or rows. A lost dedup race (concurrent re-download →
`onConflictDoNothing` returns 0 rows) unlinks the now-redundant file so the archive stays exactly
one-per-entity.
3. **Session PDF only** — the inline-streamed report. `ExportService` file-writing reports
(analytics/BOM in `routes/reports.ts`) are out of scope: they already land on disk, and the module is
about capturing the *streamed* artifact that otherwise vanishes.
4. **Fail-loud when unset; same-disk is a warning, not a block.** `REPORT_ARCHIVE_ROOT` unset/blank →
archival DISABLED with a loud `logger.error`, but report *delivery* is unaffected (the download still
works). If the archive root shares a physical disk with the Postgres data dir we `logger.warn`
(compared via `st_dev` vs `SHOW data_directory`); `REPORT_ARCHIVE_ALLOW_SAME_DISK=true` acknowledges
and downgrades to `info`. Unlike backups (Module 12, which *refuses* to schedule on same-disk),
reports are not DR backups, so same-disk never blocks.
5. **Archival must never break report delivery.** All archive work is wrapped: setup failures return
`null`, the write stream has an isolated `error` handler (a full disk logs + skips the DB row instead
of crashing the response pipe), and `finalize()` swallows+logs every error. The HTTP response path is
never coupled to archive success.

**Rejected alternatives:**
(a) Re-render the report server-side for the archive — a second code path that can silently diverge
from what the operator received; the tee guarantees identity with zero duplication.
(b) One row/file per download (audit-style history) — reports are deterministic per session; N copies
of the same artifact waste disk and obscure the canonical one. Chose dedup + race-loss cleanup.
(c) A hard block / refuse-to-serve on same-disk (mirroring backups exactly) — too aggressive: a
missing/misconfigured archive must never stop an operator downloading their report. Downgraded to a
warning with an explicit ack env var.
(d) Store the PDF as a DB blob — bloats the DB and the backup set; the filesystem root (path + size +
sha256 recorded in `report_archive_record`) matches the existing backup-file pattern.

**Touches:** db — `schema/admin.ts` (`reportArchiveRecordTable` + `ReportArchiveRecord` type; unique
`report_archive_type_entity_idx` on `(report_type, related_entity_id)` + `report_archive_type_idx`);
new idempotent migration `add-report-archive-record.ts`. server — new
`services/report-archive-service.ts` (`beginReportArchive` → tee sink: dir
`{root}/{year}/{month}/{report_type}/{entity}_{ts}.pdf`, streaming sha256, dedup + race-loss unlink,
same-disk warn); `routes/sessions.ts` (`/report/pdf`: open sink after `doc.pipe(res)`, `doc.pipe(
archive.stream)`, `await archive.finalize()` after `doc.end()`). tests — new
`services/__tests__/report-archive-service.test.ts` (5). config — `REPORT_ARCHIVE_ROOT` (+ optional
`REPORT_ARCHIVE_ALLOW_SAME_DISK`).

**Verification:** `pnpm run typecheck` clean. `report-archive-service.test.ts` **5/5** (unset root →
`null` + error logged; already-archived → `null`, no file created; happy path → file tee'd under
`{root}/.../session/42_…​.pdf`, row records `file_size_bytes` = on-disk size and a 64-hex sha256; lost
race `insert []` → file unlinked; same-disk with ack → `info` not `warn`). Full api-server default
suite (integration off) **288 passed / 26 skipped (30 files)** (was 283/19 — +5 archive unit tests,
+7 skipped from the still-gated notification-scope integration file). feeder-scanner **40 passed (3
files)** (server-only change; unaffected). Migration validated against a fresh scratch DB
(`smtverification_m15test`): ran twice → idempotent (`IF NOT EXISTS` no-op on rerun); resulting table
columns + both indexes match `schema/admin.ts` exactly; scratch DB dropped. `add-report-archive-
record.ts` **not yet run against the dev DB** — run it (or `drizzle-kit push`) before enabling the
feature there.
**Git:** uncommitted (commit-only-when-asked).

## 2026-08-31 — Security audit Item 1: deleted stale insecure `src/app.js` / `src/index.js`

**Context:** `artifacts/api-server/src/app.js` (+ `src/index.js`) sat next to the real `.ts` sources,
both git-tracked, dated Aug 7. `app.js:27` was `app.use(cors())` — wide open, no origin restriction —
versus `app.ts`'s strict `ALLOWED_ORIGINS` gate. Production was safe only by an implicit resolution
property (esbuild tries `.ts` before `.js`, and the deployed process runs the bundled `dist/index.mjs`
built from `src/index.ts`). Any alternate run path (`node src/index.js`, a dev launcher, a JS-first
resolver) could silently execute the insecure CORS config with no warning.

**Decision & why:** Delete both files. First proved they are dead code, not just unused-by-luck:
(1) `build.mjs:18` entry is `src/index.ts`; (2) the systemd launcher `/usr/local/bin/start-smtverify-
api.sh` runs `dist/index.mjs`; (3) no `.sh`/deploy/CI step invokes `node src/index.js` / `src/app.js`
(grep clean); (4) CI only greps `src/app.ts`; (5) every test imports `"../app"` extensionless, and the
`cors-origin` test loads that import and asserts a 403 for `evil.example.com` — it passes, empirically
proving vitest resolves the import to the strict `app.ts`, not `app.js`. So deletion changes no runtime
or test behavior; it removes a latent foot-gun.

**Rejected alternatives:**
(a) Leave them and add `.js` to `.gitignore` / a lint rule — the files would still exist on disk and
be executable by an alternate entry point; deletion is the only real fix.
(b) Rewrite `app.js` to mirror `app.ts`'s strict CORS — pointless duplication of a file that should not
exist; it would drift again.
(c) `git rm` (stage the deletion) — used plain `rm` to keep the change unstaged (commit-only-when-
asked); the tracked-file deletion still shows in `git status`.

**Touches:** deleted `artifacts/api-server/src/app.js`, `artifacts/api-server/src/index.js`. No source,
build, test, or deploy file edited.

**Verification:** `node build.mjs` succeeds → `dist/index.mjs` (5.1 MB) produced. `pnpm run typecheck`
clean. api-server suite **288 passed / 26 skipped (30 files)**; feeder-scanner **40 passed (3 files)** —
unchanged from before deletion, confirming nothing imported the `.js` files. Booted `dist/index.mjs`
(`DOTENV_CONFIG_PATH=../../.env`, PORT 4055): logged `Server listening on http://0.0.0.0:4055`, and
`GET /api/health` → **HTTP 200** `{"status":"ok","db":{"ok":true,...}}`. Process stopped after the
check. (Pre-existing `BACKUP_DIR unset` error at boot is unrelated to this item.)
**Git:** uncommitted (commit-only-when-asked).

## 2026-08-31 — Security audit Item 2: boot guard refuses TRUST_PROXY-active + COOKIE_SECURE=false

**Context:** `TRUST_PROXY` (`app.ts:33-35`) makes Express trust `X-Forwarded-For` for `req.ip`, which
`deviceGuard` uses for the entire Module 10 IP allow-list. Enabled without a real reverse proxy in
front (one that overwrites the header), any client can spoof `X-Forwarded-For` to an allow-listed IP
and bypass device restriction. `COOKIE_SECURE=false` (`routes/auth.ts:68`) is an intentional escape
hatch for LAN-over-HTTP installs (plaintext session cookies). The two TOGETHER — proxy trust without a
proxy, on a plaintext-cookie install — is the realistic `.env`-copied-from-wrong-env misconfiguration
that defeats the security model with no visible symptom until exploited.

**Decision & why:** Add a startup gate in `lib/validateEnv.ts` (where required-env validation already
lives, run at `app.ts:22` before anything binds). New pure helper `checkProxyCookieSafety(env)` returns
an error string when the dangerous combo is present, else null; `validateEnv()` calls it and
`process.exit(1)` with that message. **Hard failure, not a warning** — the audit found warning-only
guards (bootstrap allow-all) get left in place unnoticed, so this blocks startup outright. "Proxy trust
active" matches app.ts's own set-condition exactly: `TRUST_PROXY` set, not `"false"`, and not `"0"` (0
hops = don't trust XFF) — so it fires for `"true"`, a positive hop count, and an IP/subnet/`loopback`
spec. `COOKIE_SECURE=false` is the exact string check `routes/auth.ts` uses. The error names the risk
(IP-spoof bypass + plaintext cookies) and the two fixes (real proxy + `COOKIE_SECURE=true`, OR unset
`TRUST_PROXY` for direct LAN).

**Rejected alternatives:**
(a) Warn-only log — explicitly rejected by the finding; unnoticed warnings are how this class of
misconfig survives to production.
(b) Restrict the trigger to literally `"true"` / hop-count>0 (per the finding's parenthetical) — an
IP/subnet trust value equally enables XFF trust, so limiting to those two would leave a real hole.
Broadened to app.ts's "is trust proxy on" definition; `"0"` and unset stay safe. Documented the exact
trigger set so it reads as intentional.
(c) Put the check in `app.ts` inline next to `app.set("trust proxy", …)` — less testable; a pure helper
in `validateEnv.ts` unit-tests without spawning a process, and keeps all config gating in one place.

**Touches:** `artifacts/api-server/src/lib/validateEnv.ts` (new `checkProxyCookieSafety` + call in
`validateEnv`); new `src/lib/__tests__/validateEnv.test.ts` (8 tests); `.env.example` (documented
`TRUST_PROXY` + the startup gate next to `COOKIE_SECURE`, so it reads as an intentional gate).

**Verification:** `pnpm run typecheck` clean. New guard test **8/8** (dangerous: true/hop-count/subnet ×
`COOKIE_SECURE=false` → message; safe: both unset, proxy-only, secure cookies, `COOKIE_SECURE=false`
alone, `false`/`0` proxy, whitespace-only → null). Full api-server suite **296 passed / 26 skipped (31
files)** (was 288/26 — +8). End-to-end against a fresh `node build.mjs` bundle: dangerous combo
(`TRUST_PROXY=true COOKIE_SECURE=false`) → process **exits 1** and logs the `Refusing to start:` message;
safe combo (`TRUST_PROXY=true COOKIE_SECURE=true`) → `Server listening on http://0.0.0.0:4057`. No
existing config-validation test affected (no test sets these env vars).
**Git:** uncommitted (commit-only-when-asked).


## 2026-08-31 — Security audit Item 3: verified real `.env` / backup / archive permissions (supersedes "sudo-only folder")

**Context:** The earlier "put `.env` in a sudo-only folder" request was never actually verified against
the live filesystem — and the standing memory (`env-secrets-layout`) claimed this deploy dir is an
`ntfs-3g` mount showing a "misleading 777" that can't honor Unix bits, and that root `.env` is a symlink
into the workspace. Item 3 was to establish the *real* enforced permissions and fs semantics before
declaring any lockdown "done", and to apply a straightforward `chmod` only if this is a native-behaving
fs (else stop and ask before any relocation/mount change).

**Findings (measured, not assumed):**
- **Filesystem is `ntfs3` (in-kernel driver) mounted with `acl`**, `uid=1000,gid=1000` — a single-user
  mount. `chmod` **is honored and persists** here (proven empirically 600→644→640). This **overturns the
  memory's `ntfs-3g` "misleading 777" assumption** — that note was stale; Unix mode bits are real on this
  mount.
- Root `.env` is a **regular file at `600`**, not a symlink (memory's symlink layout is also stale).
  `artifacts/api-server/.env`, all `.env.bak-*`, `.env.dev`, and `artifacts/feeder-scanner/.env` were
  already `600`. Good.
- **`feeder-verification/.env` was `764` (`-rwxrw-r--`) — world-readable — and contains real secrets**
  (`DATABASE_URL`, `JWT_SECRET`, `NEXTAUTH_SECRET`, `CRON_SECRET`). A genuine local-read exposure.
- `backups/` (empty, `.gitkeep` only) and `artifacts/api-server/backups/` (14 real DB dumps, up to
  ~121 MB) were dirs at `775`; the `.sql` dumps were `644`/`664` — **world-readable full-database dumps**
  (credentials-at-rest, session data, audit rows).
- `BACKUP_DIR` and `REPORT_ARCHIVE_ROOT` are **both UNSET** in root `.env`, so scheduled backups and the
  M15.3 report archive are disabled at runtime (confirmed by the boot log: "BACKUP_DIR unset"); no report
  archive dir exists to lock down. The 14 dumps are historical/manual, not from an active job.
- **No secrets are in git**: both the `.sql` dumps and `feeder-verification/.env` are gitignored
  (`git check-ignore` = ignored, `git ls-files` empty). The exposure is on-disk-local only.

**Decision & why:** This is exactly the finding's "straightforward `chmod` on a native fs that simply
wasn't applied" case, so I applied it (no confirmation gate needed; no relocation): `chmod 600
feeder-verification/.env`; `chmod 700 backups artifacts/api-server/backups`; `chmod 600
artifacts/api-server/backups/*.sql`. `600`/`700` (owner-only) matches the mode the other `.env` files
already use and the single-user `uid=1000` mount. The earlier "sudo-only folder" goal is met by
owner-only bits on this mount — the folder is already owned solely by uid 1000; a root-owned/sudo dir
would add nothing a local single-user box doesn't already have, and would need explicit sign-off.

**Rejected alternatives:**
(a) Relocate `.env`/backups off the NTFS mount or into a root-owned sudo-only directory (the original
phrasing). Rejected: the mount honors Unix perms and is already single-user `uid=1000`; `600`/`700`
achieves owner-only at-rest, so a relocation/mount-level change is unwarranted — and per protocol it
would require explicit confirmation, which owner-only bits make unnecessary.
(b) `chmod 400` the `.env` files (read-only). Rejected: editors/tooling rewrite these; `600` matches the
existing convention for every other `.env` here.
(c) Leave the DB dumps at `664` because they're gitignored. Rejected: gitignore keeps them out of the
repo, not off the local disk — a full DB dump readable by any local account leaks credentials, session
data, and audit content. Owner-only is the correct at-rest posture.

**Touches:** No source/code changes. On-disk mode fixes only: `feeder-verification/.env` `764→600`;
`backups/` & `artifacts/api-server/backups/` `775→700`; 14 `*.sql` dumps `644|664→600`. Memory
`env-secrets-layout` / `device-guard-security-model` to be corrected (fs is `ntfs3+acl` honoring chmod;
root `.env` is a plain `600` file, not a symlink).

**Verification:** `stat -c '%a'` before → after: `feeder-verification/.env` `764→600`; both backup dirs
`775→700`; `.sql` dumps `{644,664}` → **all 14 = `600`** (`stat | sort | uniq -c` = `14 600`). Re-checked
with `stat -L` (symlink-resolving) to confirm the enforced mode, not a link's mode. `chmod` persistence
independently proven on this mount (600→644→640 round-trip). No typecheck/test run — no code changed.
**Git:** uncommitted (commit-only-when-asked).


## 2026-08-31 — Security audit Item 4: release tarballs audited — CLEAN, no secret leak; added packaging secret-scan

**Context:** Verify the 5 shipped release tarballs (`smt-verification-v2.{2.1,2.2,2.3,3.0,4.0}.tar.gz`)
don't bundle real secrets, and confirm packaging still builds from a git tag (not a raw working-dir tar).
Read-only investigation first; only report a leak — and add automation — after establishing the facts.

**Findings — NO SECRET LEAK. No rotation required.** (Investigated read-only before any change.)
- **Packaging is correct:** `scripts/package-release.sh:32` builds via `git archive --format=tar <TAG>`
  into a staging dir, prunes dev-only paths (`.dev-docs`, `.github`, `docs/reports`, `docs/internal`,
  `README.md`), then re-tars. Since the tree comes from a *committed tag* and `.env` (plus DB dumps,
  `feeder-verification/.env`) are gitignored, secrets cannot enter the archive.
- **All 5 tarballs scanned** three ways — by filename (`.env`/`*.pem`/`*.key`/`credential`), by content
  (secret-key assignments with a non-placeholder value; `postgres://user:pass@host`), and by value
  *signature* (length + hex-ness). **Every hit was a placeholder or a localhost/test value:**
  - Secret keys appear only in `.env.example` (template `change-me…`/`replace_with…`) and in planning
    docs (`MASTER_IMPLEMENTATION_PLAN_V2.md`, old `docs/internal/DEPLOYMENT_RUNBOOK.md`,
    `feeder-verification/public/*.md`) as **hyphenated/word-like samples** — signature analysis found
    **zero** 64-hex `openssl rand`-style values. A real generated secret would be 64 contiguous hex chars;
    none exist in any tarball.
  - Every `postgres://…` URL is `@localhost` (test DSNs `test:test@localhost`, seed/bootstrap in
    `setup.sh`/`reseed.cjs`/`deploy-client.sh`) or the literal placeholder `…@DBHOST:5432/DBNAME` (a doc
    example in the pre-prune runbook). No real remote host, no real credential.
  - `.npmrc` ships in every tarball but contains only pnpm flags (`auto-install-peers=false`,
    `strict-peer-dependencies=false`) — **no `_authToken`/`_password`**.
  - No `*.pem`/`*.key`/keystore/`id_rsa` files; no shipped `CREDENTIALS.txt` (it's generated on the
    client by `setup.sh`).
- **Process note (not a leak):** git tags present are `v2.1.1, v2.2.0, v2.3.0, v2.4.0`, but tarballs
  `v2.2.1/2.2.2/2.2.3` exist with **no matching tag** — those three patch bundles were packaged ad-hoc,
  not from a tag. They audit clean, but it shows the tag-only discipline wasn't always followed. The
  current script enforces tag-only (`git rev-parse "$TAG"` aborts if the tag is absent), and the new scan
  below is the backstop.

**Decision & why:** Clean audit ⇒ per the finding, add an automated secret scan to
`scripts/package-release.sh`. It runs on the staged, pruned tree *before* `tar -czf`, so a leak aborts
(exit 1) **before** any artifact is produced. It flags only unambiguous real artifacts — a non-example
`.env`, key/cert/keystore/ssh files, a shipped `CREDENTIALS.txt`, an `.npmrc` auth token, or a 40+‑hex
secret assignment — and deliberately ignores `.env.example` and the hyphenated/`change-me` doc
placeholders (proven not to false-positive on the current clean tree).

**Rejected alternatives:**
(a) Scan the finished `$OUT` tarball instead of the staged tree. Rejected — scanning `$ROOT` pre-pack
aborts before writing a leaky artifact and needs no re-extract; content is identical to the tarball.
(b) Add a `postgres://…@<remote>` heuristic to the scan. Rejected as brittle — the only non-localhost hit
anywhere was the `DBHOST` placeholder, a real remote credential would live in a real `.env` (already
caught), and a naive check would false-positive on legitimate doc examples and break every future build.
(c) Regenerate/rebuild the older ad-hoc tarballs from tags. Rejected — not asked, and they audit clean;
noted the tag gap instead.

**Touches:** `scripts/package-release.sh` (added the secret-scan guard block between the prune step and
`tar -czf`). No application code. The `v2.4.0` tarball was regenerated by the clean-run test (it is
gitignored/untracked and byte-reproducible from the tag); the other four tarballs were left untouched.

**Verification:** `bash -n` clean. Real run `./scripts/package-release.sh v2.4.0` → "Secret scan: clean."
+ tarball produced, **exit 0**. Poison test (tree seeded with a real `.env`, a `.pem`, `CREDENTIALS.txt`,
an `.npmrc` `_authToken`, and a 64-hex `AUDIT_HMAC_SECRET`) → guard collected **all 5** violations and
would **exit 1**, while correctly ignoring the sibling `.env.example` and a `localhost` DSN. No
typecheck/test suite run — the change is a bash packaging script, not app code.
**Git:** uncommitted (commit-only-when-asked).

---

## Changeover — remove MANUAL verification mode (keep AUTO + AUTO_LEGACY only)

**Context:** The New Changeover screen offered three modes: AUTO, MANUAL, AUTO_LEGACY. In the live
scan path (`POST /sessions/:id/scans`, `sessions.ts`) the MANUAL and AUTO branches run **identical**
accept/reject logic (match→ok; no-match+expected-MPN→reject; no-match+no-expected→accept) and both hit
the same BOM check — verified in code (branches at ~1913/1928, gate `mode === "AUTO" || mode === "MANUAL"`).
MANUAL therefore added a user-facing option that behaved exactly like AUTO. AUTO_LEGACY is genuinely
distinct (pre-loads feeders in BOM order; different operator scan flow) and stays.

**Decision & why:** Drop MANUAL as a **selectable** mode only — remove it from the creation UI and from
the three server-side write-whitelists that admit a mode on create/PATCH. New sessions can now only be
AUTO or AUTO_LEGACY. Confirmed with the user (three explicit answers):
- **Scan behavior is identical to now** — MANUAL≡AUTO already, so removing the option changes nothing
  operationally; BOM verification is unaffected.
- **Supervisor password-override survives unchanged** — it was never gated on MANUAL in the live
  splicing flow. `handleOverride` (`Splicing.tsx`) fires from the failure/retry workflow-lock and is
  validated by `/api/auth/verify-override` (password + role), independent of verification mode. It keeps
  working under AUTO and AUTO_LEGACY. (The only MANUAL-gated override was in `verification.ts`'s
  `POST /verification/scan`, which the frontend never calls — left untouched.)
- **Legacy NULL-mode rows keep showing MANUAL** — the read-side `?? "manual"` / `COALESCE(…, 'manual')`
  fallbacks are deliberately **kept**, so historical sessions render exactly as before. All MANUAL
  *read/parse/display* support (report `modeText`, ActiveSession badge, scan-path recognition of a stored
  MANUAL) is preserved; only the ability to *choose* MANUAL for a new session is gone.

**Rejected alternatives:**
(a) Flip the read-fallbacks from `'manual'` to `'auto'` so no report ever shows MANUAL. Rejected — user
chose to leave history as MANUAL; re-labelling old NULL rows would rewrite how past changeovers read.
(b) Rip out the whole override/`manual_pass`/`requiresOverride` machinery with MANUAL. Rejected — user
chose to keep the override, decoupled from MANUAL; it is a live supervisor safety valve.
(c) Also delete MANUAL from `session.schema.ts` / `scan.schema.ts` enums. Not done — those Zod schemas
are **not imported** by any live route (dead code); per surgical-change policy, flagged not deleted.
(d) Collapse AUTO_LEGACY too. Rejected — it drives a real, different scan flow.

**Touches:**
- `artifacts/feeder-scanner/src/feeder/pages/NewSession.tsx` — removed the MANUAL `<SelectItem>`, narrowed
  the `verificationMode` state union to `"AUTO" | "AUTO_LEGACY"`, updated the mode comment.
- `artifacts/api-server/src/routes/sessions.ts` — dropped `MANUAL` from the three write-whitelists (create
  `finalVerificationMode`, `PATCH /sessions/:id`, `PATCH /sessions/:id/mode`) and their error strings. All
  read-side `'manual'` fallbacks and the scan-path MANUAL branch left intact (historical support).
- No change to override wiring, `verification.ts`, the schemas, ActiveSession/Splicing read paths, or DB data.

**Verification:** api-server `tsc --noEmit` → **0 errors**; feeder-scanner `tsc -b` + `--noEmit` →
**0 errors**. api-server `vitest run` → **295 passed, 26 skipped**; the lone failure
(`admin-audit-events.test.ts > POST /users`) was a 5 s bcrypt-cost-12 timeout under full-suite load,
**unrelated to this change** and green in isolation (6/6). feeder-scanner `vitest run` → **40 passed**.
**Git:** uncommitted (commit-only-when-asked).

---

## Trial Session (skip-BOM) — verify feeder number only, accept any MPN (changeover + splicing)

**Context:** A "Trial Session — skip BOM (data collection · supervisor only)" is created with
`bomVerificationSkipped=true` **but still selects a real BOM** (bomId is set). Free Scan Mode is a
separate axis (`bomId === null`). Bug reported by the user: in the **changeover feeder-verification**
scan path (`POST /sessions/:id/scans`, `sessions.ts` STEP 3), the skip flag was **never consulted** — it
only bypassed validation when `bomId === null` (Free Scan). So a Trial session with a BOM still ran
strict MPN validation and rejected mismatches. Meanwhile the **splicing** path (`POST /sessions/:id/splices`)
had a `bypassBom` that went the *other* way — it accepted **unknown feeders** too. Neither matched the
intended Trial semantics.

**Decision & why:** Make both paths enforce the same Trial rule, confirmed by the user: **the feeder
number must exist in the BOM (reject if not found), but ANY MPN/part-number is accepted (no match
required).** Duplicate-feeder blocking is retained in Trial mode (user-confirmed).
- **Changeover path** (`sessions.ts` STEP 3): added `const bomVerificationSkipped = session.bomVerificationSkipped === true;`
  and, in the branch where the feeder *is* found in the BOM, short-circuit to `scanStatus = "ok"` with a
  "Trial Session — MPN not validated" message before the AUTO/MANUAL MPN matching. The pre-existing
  feeder-not-found reject (`!selectedItem`) and the duplicate-scan guard are untouched, so feeder-exists
  and duplicate rules still apply.
- **Splicing path** (`sessions.ts`): changed the feeder-lookup guard from `if (!bomItem && !bypassBom)`
  to `if (!bomItem)` so an unknown feeder is **always** rejected — including Trial. `bypassBom` now only
  skips the old/new-spool **MPN** gates (already the case at those two sites), matching "any MPN." Updated
  the `bypassBom` comment to state the new semantics.

**Rejected alternatives:**
(a) Accept everything in Trial (no feeder check) — the old splicing behavior. Rejected — user explicitly
wants the feeder number verified in both paths.
(b) Also skip the duplicate-feeder guard in Trial. Rejected — user chose to keep it.
(c) Route Trial through Free-Scan (`bomId === null`). Rejected — Trial deliberately keeps the BOM linked
(for the feeder-exists check and reporting); it is a distinct axis from Free Scan.

**Touches:** `artifacts/api-server/src/routes/sessions.ts` — (1) new `bomVerificationSkipped` const +
accept-any-MPN branch in the changeover feeder scan handler; (2) splicing feeder guard tightened to always
require the feeder in BOM + updated `bypassBom` comment. `artifacts/feeder-scanner/src/feeder/pages/ActiveSession.tsx`
— the **Loading tab** did client-side MPN matching (`if (!match)` reject at the spool/MPN step) that fired
before the server was ever consulted, so a Trial scan was rejected client-side; added a `bomVerificationSkipped`
derived flag (read off the GET /sessions/:id payload, cast like Splicing does) and a Trial fast-path in the
MPN step that accepts any scanned value and advances to the lot step. Feeder-exists + duplicate checks in the
feeder step are untouched. No schema or DB change (the Trial checkbox already sends `bomVerificationSkipped`).
Downstream `bomItem?.` optional-chaining in the splicing path is now technically redundant but left as-is (surgical).

**Verification:** api-server `tsc --noEmit` → **0 errors**, `vitest run` → **296 passed, 26 skipped**.
feeder-scanner `tsc -b` + `--noEmit` → **0 errors**, `vitest run` → **40 passed**. Note: the api-server
change requires a server rebuild/restart to take effect on a running install; the client change requires a
feeder-scanner rebuild.
**Git:** uncommitted (commit-only-when-asked).

## Notifications — apply the Module 14 targeting migration + add a feed tone

**Context:** User reported that the bell notification section showed nothing — "the qa que verificationa dn all
the notitfication are not arrived" — and specifically that submitting a session to QA produced no notification.
They also asked for a notification tone, and that the bell carry **only QA/update events, not** per-scan MPN
pass/fail verdicts.

**Root cause (not missing wiring — schema drift).** The Module 14 migration had never been applied to the live
`smtverification` DB. `lib/db/src/schema/notifications.ts` declares 13 columns plus a `notification_seen`
table; the live DB had **7 columns and no `notification_seen`** (`event_class`, `target_role`, `target_user_id`,
`related_entity_type`, `related_entity_id`, `created_by_user_id` all absent). `lib/notify.ts` `pushNotification`
inserts all 13, so every insert threw — and it is deliberately best-effort (`catch { logger.warn(...) }`,
mirroring `auditLog`'s discipline), so the request still returned 200 and the failure was invisible. Newest
surviving row was `id 63` (2026-08-30 22:40), i.e. nothing written since. `GET /api/notifications` would also
have failed, since it selects `target_role` and left-joins `notification_seen` — so the bell had no source.

**Decision & why:**
- **Ran the existing migration** `lib/db/src/add-notification-targeting.ts` (via `lib/db`'s local `tsx`)
  against `smtverification`. It was already written, idempotent, and additive (`ADD COLUMN IF NOT EXISTS` ×6,
  `CREATE TABLE IF NOT EXISTS notification_seen`, 4 × `CREATE INDEX IF NOT EXISTS`) — authoring a new script
  would have duplicated it. All new columns nullable, so the 63 pre-existing rows stay valid and read as
  un-targeted/global (no backfill — user did not ask, and global visibility is the correct reading for
  pre-Module-14 rows).
- **Tone:** added `playSuccessBeep()` from the existing `utils/audio.ts` to `NotificationFeedListener`, gated
  on `fresh.length > 0` — i.e. **once per poll batch, not per row**, so a backlog of N rows chimes once rather
  than N times. Placed after the existing `primedRef` baseline guard, so signing in does not chime for history.
  Chosen over `NotificationSystem`'s `playBuzzer` (200 Hz sawtooth, reserved for errors) and over adding a new
  sound asset.
- **MPN pass/fail exclusion — verified already true, no code change.** Audited all 12 `pushNotification` call
  sites: `qa_request` (`sessions.ts:1659` submit-qa, `:1710` submit-splicing-qa), `qa_result`
  (`verification.ts:1845/1943/2252`), `handover` (`sessions.ts:1198`), `bom` (`bom.ts` ×6), `broadcast`
  (`admin.ts:682`). Scan verdicts never reach the server feed — they only hit the local toast/indication path.
  The bell reads solely from `GET /api/notifications` (`NotificationBell.tsx:62`) and the old local
  `store/useNotificationBellStore.ts` that used to let scan toasts leak in is already deleted.

**Rejected alternatives:**
(a) Write a new migration script. Rejected — `add-notification-targeting.ts` already does exactly this.
(b) `drizzle-kit push`. Rejected — it reconciles the whole schema and could touch other drifted tables
(`changeover_sessions`/`feeder_scans` are empty and `feeder_scans.session_id` is `text` vs `integer` elsewhere);
the raw-SQL script is surgical.
(c) Make `pushNotification` throw instead of warn, so drift surfaces loudly. Rejected as out of scope — a feed
insert must never break the request path. Worth revisiting separately.
(d) Chime per notification row. Rejected — a 10-row backlog would machine-gun the operator.
(e) Add filtering to exclude scan verdicts from the bell. Rejected — they were never in it; the fix would have
been a no-op guarding against a path that does not exist.

**Touches:** DB `smtverification` — 6 nullable columns on `notifications`, new `notification_seen` table,
4 indexes (data-preserving; 63 rows before and after). `artifacts/feeder-scanner/src/components/NotificationFeedListener.tsx`
— `playSuccessBeep` import + 3-line batch-level chime with comment. No server code changed. **`.env.dev`'s
`smtverification_dev` does not exist on this host** (`pg_database` lists `smtverification`, `smtverify`,
`feeder_verification_dev`, `infizent_db`, `smt_test_l3`, `mydb`, `test_db`), so the requested dev-DB migration
was a no-op — not run, no database created.

**Verification:** pre/post `information_schema.columns` (7 → 13), `to_regclass('notification_seen')`
(MISSING → present), `pg_indexes` (2 → 7), `count(*)` 63 → 63. Live smoke test: full 13-column insert matching
`pushNotification` succeeded (`id 64`, `event_class=qa_request`, `target_role=qa`), read back through the shape
`GET /notifications` selects, then deleted. api-server `tsc --noEmit` → **0 errors**, `vitest run` → **296
passed, 26 skipped**. feeder-scanner typecheck → **0 errors**, `vitest run` → **40 passed**. Not yet verified
end-to-end in the browser: the running api-server is still the stale 11:25 `dist` build and the frontend needs
a rebuild to pick up the tone.
**Git:** uncommitted (commit-only-when-asked).

---

## Store dashboard — build Module 11.4 Reel/Lot Master + 11.7 issue-to-line

**Context:** The storekeeper dashboard rendered only a "coming soon" placeholder
(`store/StoreDashboard.tsx`, 29 lines, unchanged since Module 10). Not a bug — the store
module was never built. The `/store` window, `storekeeper` role, and store-device session
binding (Module 10.4) all work; only the material-inward layer behind them was missing. User
chose (via AskUserQuestion) the **full §11.4 + §11.7**: receive a physical reel into store, then
issue it to a line — the issue event §11.7 says a future loading-check (§11.5) will validate
against.

**Decisions & why:**

1. **`reels.part_number` is TEXT, not an FK to `components`.** Spec §11.4 models
   `reel.component_id → Component Master`, but the live `components` table holds **5 seeded rows**
   and only **3 of 46 `bom_items`** carry a `component_id`. An FK would let store receive reels for
   only those 5 parts. Text matches how every existing match in this system works — `verifyMPN`
   (`sessions.ts:145`) is text-on-text against `bom_items.mpn_1..8`/`internal_id`. Stored
   uppercase-normalized so a later §11.5 lookup is case-stable.
2. **`current_line_name` is TEXT validated against the `approvers` 'line' roster, no `lines`
   table.** There is no lines entity: lines live as free text on `sessions.line_name` (already
   inconsistent — "Line- 01", "LINE - 02", "Line - 01") and as `approvers` rows with
   `category='line'` — the same list `NewSession.tsx:385` offers. `POST /reels/:id/issue` rejects a
   line not in that roster (`400 unknown line`), so store can't invent a line no changeover runs on.
   See [[machine-roster-source]] (lines follow the same approvers-category pattern as machines).
3. **Status is TEXT with route-level validation, not a pg enum.** `in_stock | issued | in_use |
   consumed | expired`. Mirrors `sessions.status` / `component_alternates.approval_status` (both
   text); avoids a new enum type on a DB with known migration drift.
4. **No path back to `in_stock`.** Issue is one-way (`in_stock → issued`); `PATCH /status` only
   advances to `in_use|consumed|expired`. Un-issuing would rewrite the §11.7 traceability event.
   Re-issuing an already-issued reel → `409`.
5. **NOT wired into the changeover scan (§11.5 deferred).** The `reels` table starts empty;
   gating scans on it would reject every operator on day one. `sessions.ts` scan logic is
   untouched — zero risk to current production scanning. §11.5 enforcement is a separate, explicit
   change once reels actually populate. (User quiz confirmed: "Nothing changes" on ship day.)
6. **Bin/batch/lot/DC are traceability only — never a mismatch.** §11.4 is explicit; nothing here
   is unique-constrained, and two reels of the same `part_number` with different bin/lot insert
   cleanly (smoke-verified). No bin-change alert (§11.6) built — that belongs with §11.5.
7. **RBAC: storekeeper/admin write; storekeeper/supervisor/admin read.** Supervisor gets read so
   they can see stock without a store login; receive/issue/status stay store-side. Uses the
   existing `requireRole` (`middleware/auth.ts:93`); `storekeeper` was already a valid role.
8. **Audit via direct `db.insert(auditLogsTable)`** (`reel_received`/`reel_issued`/
   `reel_status_changed`), matching `qa-rejections.ts:285`. These rows write `chain_hash=NULL`,
   which `verifyAuditChain` skips without advancing `prev` (`auditLogger.ts:196`) — so they can't
   break the HMAC chain. See [[audit-chain-integrity]].

**Rejected alternatives:**
(a) FK to `components` (spec-literal) — 5 rows, 3 linked BOM items; unusable today. (b) New `lines`
table + `current_line_id` FK — would force migrating 3 inconsistent free-text values and changing
how `NewSession` picks a line; out of proportion. (c) Wire §11.5 enforcement now — rejected, empty
table would reject every scan. (d) pg enum for status — new type on a drift-prone DB for no gain.
(e) `drizzle-kit push` for the table — reconciles the whole schema; used a surgical idempotent
script like every other table bootstrap here.

**Touches:** `lib/db/src/schema/reels.ts` (new), `lib/db/src/schema/index.ts` (export),
`lib/db/src/create-reels-table.ts` (new idempotent migration), rebuilt `lib/db/dist/*.d.ts`.
`artifacts/api-server/src/routes/reels.ts` (new — GET list/summary, POST receive, POST issue, PATCH
status), `routes/index.ts` (import + mount). `artifacts/feeder-scanner/src/store/StoreDashboard.tsx`
(placeholder → receive form + stock table with issue/status actions).
`artifacts/api-server/src/__tests__/rbac-matrix-l1.test.ts` (+2 tiers for GET/POST `/reels`).
`sessions.ts` scan path deliberately **untouched**.

**Verification:** `reels` table created on `smtverification` (19 cols, 5 indexes, 2 user FKs),
verified idempotent (re-run = no-op). Both packages `tsc --noEmit` → **0 errors**. api-server
`vitest run` → **306 passed, 26 skipped** (was 296; +10 from the 2 new RBAC tiers × 5 roles). Live
smoke test on :4123 with a minted storekeeper token: GET empty `{reels:[],total:0}`; summary
zero-filled; receive `201` (part upper-cased, `received_date` defaulted, `received_by_name` set);
issue to bogus line `400`, to real line `200` (status→issued, line recorded), re-issue `409`; second
reel same part different bin/lot `201`; status→in_use `200`, →in_stock `400`, bad date `400`;
**operator GET `/reels` `403`**. Audit rows written unchained (4 rows, all `chain_hash IS NULL`).
All 6 smoke rows + audit rows then deleted, `reels_id_seq` reset — table left empty. Vite serves the
new `StoreDashboard.tsx` (`200`, "REEL / LOT MASTER", 4 `api/reels` refs) — HMR, no rebuild needed.
**Not yet done:** api-server `dist` rebuilt (`reel_received` present, 5.37 mb) but the **running
service is still the stale build** — needs `sudo systemctl restart smtverify-api.service` before the
routes are live in the real app.
**Git:** uncommitted (commit-only-when-asked).


## Module 15b — admin-configured report output folder (client picker + server archive)

**Context:** Reports left the system in two unrelated ways and neither was configurable. The server
renders the session report and streamed it as a download; the three client reports (session, BOM,
splicing) are built in the browser with jsPDF and went straight to the browser's Downloads folder.
Operators were expected to file them by hand, so in practice reports scattered across per-PC
Downloads directories with no archive anywhere. The ask was a folder configured *from the admin
dashboard* that both paths obey, applied to every client PC.

**Decision & why:** Two settings, not one, because the two paths cannot share a value. A browser
cannot be handed a filesystem path — the File System Access API returns an opaque, non-serializable
`FileSystemDirectoryHandle` and never a path string — so the DB stores *policy* for clients
(`clientFolderEnabled`, `folderLabel`, `organizeSubfolders`) and each PC keeps its own handle in
IndexedDB, picked once via `showDirectoryPicker()` on the admin page. The server side stores a real
absolute path (`archiveEnabled`, `archiveRoot`) that the API service writes to directly. `folderLabel`
is a display string only; it is never used to construct a path, which is what makes the split safe.
`archiveRoot` must be absolute — a relative root resolves against the API's cwd, which is
`$APP_DIR/artifacts/api-server` under systemd but the repo root in a dev shell, so the same stored
setting would mean two different folders. Precedence in `getEffectiveArchiveRoot()` is: enabled with a
root → that root; a root configured but `archiveEnabled=false` → `null`, so the checkbox is a real off
switch that also overrides `REPORT_ARCHIVE_ROOT`; nothing ever configured → the env var still works, so
existing installs do not change behaviour on upgrade. The operator-facing `GET
/api/report-output-settings` deliberately omits `archiveRoot`: every logged-in operator would otherwise
learn a piece of the host's directory layout for no functional gain. Single-row table with
`id boolean primary key default true` + a live `CHECK (id = true)`, copying `security_settings`, and the
same 10 s cache/`invalidate*Cache()` shape as `deviceStore`.

**Rejected alternatives:** (a) Package Electron so the app could write a configured path directly —
the user explicitly ruled it out; it also means shipping and updating a desktop binary per PC. (b) One
setting for both paths — impossible, per the handle-vs-path constraint above; it would have meant
either typing a path the browser cannot use or storing a handle the server cannot read. (c) A new
upload endpoint so clients without folder access POST their PDFs for the server to file — the user
chose "local folder or Downloads only"; it would also add an authenticated binary-upload surface and
duplicate every report on disk. (d) Deriving the client folder from `folderLabel` as a path — browsers
cannot resolve it, and it invites the illusion that changing the label moves files. (e) Env-var-only
config (`REPORT_ARCHIVE_ROOT`) — the ask was specifically an admin-dashboard field, and editing `.env`
means sudo plus a service restart on the client PC. (f) Widening the schema/db mocks in
`report-archive-service.test.ts` to cover the new store dependency — the db mock's
`select().from().where()` chain returns only `{limit}`, so the store's `const [row] = await …where(…)`
would still throw on a non-iterable; mocking the store down to the env var keeps every existing test's
semantics intact and puts precedence coverage where it belongs.

**Touches:** `lib/db/src/schema/report_output.ts` (new), `schema/index.ts` (export),
`lib/db/src/create-report-output-settings-table.ts` (new idempotent bootstrap),
`lib/db/src/add-report-archive-record.ts` (new). `artifacts/api-server/src/lib/reportOutputStore.ts`
(new — cached read + `getEffectiveArchiveRoot`), `services/report-archive-service.ts` (new sink),
`routes/report-output.ts` (new operator GET), `routes/admin.ts` (admin GET + PATCH),
`routes/index.ts` (mount). `artifacts/feeder-scanner/src/lib/reportFolder.ts` (new — picker, IndexedDB
handle, `unsupportedReason()`), `src/admin/pages/ReportOutput.tsx` (new — client-folder card + server
archive card), `admin/AdminNav.tsx` + `admin/AdminGate.tsx` (nav entry + route),
`pages/session-report.tsx`, `pages/bom-report.tsx` (write through the folder when granted).
Tests: `lib/__tests__/reportOutputStore.test.ts` (new, 9), `__tests__/report-output-settings.test.ts`
(new, 14), `services/__tests__/report-archive-service.test.ts` (store stubbed to the env var).

**Verification:** Both packages `tsc --noEmit` → **0 errors**. api-server `vitest run` → **329 passed,
26 skipped** (33 files); feeder-scanner `vitest run` → **40 passed** (3 files). Endpoints verified by
supertest against the real `app` rather than curl, because several routers call
`router.use(attachActor)` with no path prefix and are mounted with `router.use(xRouter)`, so *every*
unmatched `/api/*` path returns 401 — an unauthenticated curl probe cannot distinguish "route mounted"
from "route absent". The 14 tests cover admin GET/PATCH (auth, absolute-path rejection, blank→null,
label length, no-valid-field 400, CSRF 403, audit event) and the operator GET (policy-only shape, an
explicit assertion that the response body does not contain the archive path, DB-failure degradation).
esbuild bundle rebuilt — `dist/index.mjs` contains 3× `report-output-settings` and 1×
`REPORT_OUTPUT_SETTINGS_UPDATED`.
**Browser-support limit (must be told to the client):** `showDirectoryPicker` is **Chromium-only**
(Chrome/Edge/Brave/Opera — not Firefox, not Safari) and additionally requires a **secure context**, so
a plain-HTTP LAN origin like `http://192.168.x.x:4000` does **not** qualify even in Chrome. Where it is
unavailable the client reports fall back to Downloads and get **no server copy** (no upload endpoint,
by choice). `reportFolder.ts`'s `unsupportedReason()` surfaces which of the two reasons applies on the
admin page. Chromium also drops write permission between sessions, hence the
`queryPermission`/`requestPermission` re-grant path.
**Not yet done:** the running service predates this bundle — needs
`sudo systemctl restart smt-verification.service` (dev box: `smtverify-api.service`) before the routes
are live in the real app.
**Git:** uncommitted (commit-only-when-asked).

## Client deploy hygiene — prune the release payload to what setup.sh actually reads

**Context:** `scripts/package-release.sh` pruned only five paths (`.dev-docs`, `.github`,
`docs/reports`, `docs/internal`, `README.md`). Everything else in the tagged tree shipped to the
shop-floor PC: two dev-only workspaces, the load-test harness with its recorded result JSONs, Prisma
leftovers, editor configs, and every vitest suite — files that name internal routes, mocked secrets and
fixtures. One of them, `feeder-verification/public/SMTVerification-main.zip`, is a tracked 1.7 MB zip of
the whole repo sitting in a Next.js `public/` dir, i.e. it would be served over HTTP if that app ever
ran. Audited: it contains only `.env.example`, so nothing leaked, but it must not travel to a client.

**Decision & why:** One rule, applied mechanically — a path stays only if `setup.sh`, the systemd unit,
or one of the two builds actually reads it. Pruned: `artifacts/mockup-sandbox` (design sandbox),
`feeder-verification` (abandoned Next.js/Prisma prototype, and the repo zip with it), `prisma/` +
`prisma.config.ts` (nothing in the runtime imports Prisma — `build.mjs` only names `@prisma/client` in
its esbuild `external` list), `testing/`, the dev-only halves of `scripts/`
(`acceptance bench ci reports src`, plus `package-release.sh`, `seed-stress-test.ts`,
`test-full-system.sh`, `test-sprint-09.sh`, `migrate-users-to-uuid.sh`, `post-merge.sh`),
`opencode.json`, `.markdownlintrc.json`, `docs/VERIFICATION_16_FIELD_IMPLEMENTATION.sh`, and every
`__tests__` dir / `*.test.*` / `*.spec.*` file. Removing whole workspace packages is safe because
`pnpm-workspace.yaml` uses globs — an unmatched glob is skipped and `pnpm install --frozen-lockfile`
still succeeds; verified before writing the prune (10 projects → 8, exit 0), with a control `left-pad`
injection proving the frozen-lockfile check is genuinely enforced (`ERR_PNPM_OUTDATED_LOCKFILE`).
Paired the prune with a **completeness guard**: a 21-path list of everything setup.sh, the unit, or a
build reads, checked after pruning. A too-broad prune line now fails at packaging time on the dev
machine instead of at 2 a.m. on the client PC — the prune list is the kind of thing that rots silently,
and a `rm -rf` has no natural failure mode.

**Rejected alternatives:** (a) An allow-list tarball (`git archive` only listed paths) — inverts the
default so every new runtime file is missing until someone remembers to add it; the failure mode is a
broken install, whereas a stale deny-list only ships junk. (b) Pruning `artifacts/feeder-scanner/electron`
— the desktop build scripts (`build:electron`, `dist`) read it and `electron` stays a devDependency
either way, so the client's `pnpm install` still downloads it; removing the source without touching the
manifest buys nothing and breaks a build path. (c) Removing `electron` from the manifest to save the
client that download — changes `package.json`, which breaks `--frozen-lockfile`, which is the one thing
that must keep working. (d) Pruning `scripts/install-local.sh` / `deploy-client.sh` as "competing
installers" — they are alternate install paths, not dev-only, and I have not verified they are dead;
mentioned rather than deleted. (e) Pruning `infizent-start-server.bat` / `infizent-stop-server.bat` —
unreferenced and useless on Ubuntu, but they are a Windows *production* launcher and 2 KB; if a client
runs Windows, removing them breaks their start-up. Kept, flagged.

**Touches:** `scripts/package-release.sh` (prune list + completeness guard). No runtime code.

**Verification:** Ran the modified packager against the existing `v2.4.0` tag: guard passed
("Release contents: complete"), secret scan clean, tarball **3.5M → 1.2M**. Side effect worth
recording: that run overwrote the local `smt-verification-v2.4.0.tar.gz`, and `tar -czf` is not
byte-reproducible (re-pack ordering differs), so the original bytes could not be restored — the
tarball was rebuilt with the unmodified HEAD script (a valid v2.4.0 payload) and
`smt-verification-v2.4.0.tar.gz.sha256` re-pinned to it. Both files are untracked and the tarball is
gitignored, so git history is unaffected; any copy already on a client is unaffected.
**Git:** committed as part of the v2.5.0 release (user asked for the push).

## Lock the client install directory — root-owned, sudo-only to modify

**Context:** `setup.sh` ended an install with the whole tree owned by the person who ran it
(`chown -R "$ORIG_USER"` in Phase 4, never undone), its own comment stating the intent: "Source, dist,
and node_modules stay owned by the install user so they can be rebuilt without sudo." On a shop-floor
PC that means the operator sitting at the machine can edit `dist/index.mjs` — or a `.ts` file and
rebuild — and change verification logic, the audit chain, or the license check. `CREDENTIALS.txt`
(DB password + license activation string) was `chmod 600` but owned by that same user, so readable
without sudo. The systemd unit also listed `ReadWritePaths=$APP_DIR`, granting the service write access
to its own code.

**Decision & why:** A new `scripts/lock-app-dir.sh` with `lock` / `unlock` / `status`, called by
`setup.sh` at the end of Phase 6. Locked state is `root:smt-app` with `chmod -R u=rwX,g=rX,o=` → dirs
750, files 640: root writes, the service account reads via the group, nobody else sees it. Read access
was never the threat; write access is. The capital `X` matters — it sets `+x` only where it is already
set or the target is a directory, so `setup.sh` and the ~hundreds of `node_modules/.bin` binaries keep
their executable bit while plain source files lose it (root cannot exec a file with no `x` bit set for
anyone, so a blanket `g-x,o-x,a-x` would have bricked the rebuild path). Four directories are carved
back to `smt-app` after the recursive pass: `logs`, `exports`, `/var/backups/$DB_NAME`, and
`artifacts/api-server/exports` — the last one because `ExportService.EXPORT_DIR` is
`resolve(process.cwd(), "exports", "reports")` and the unit's `WorkingDirectory` is
`artifacts/api-server`, so CSV/XLSX exports land there and **not** in `$APP_DIR/exports`, which setup.sh
was the only thing creating. That path mismatch was latent and harmless while the tree was
world-writable; locking would have turned it into a hard failure on the first export, so it is fixed
here rather than left as a surprise. `.env` becomes `root:smt-app 640` (service reads, only root
writes — strictly tighter than the previous `smt-app:smt-app 600`, which let the service rewrite its
own secrets) and `CREDENTIALS.txt` becomes `root:root 600`, so reading it now needs `sudo cat`, which
the closing message says. `ReadWritePaths` was narrowed from `$APP_DIR` to just the four runtime dirs:
defense in depth, so a compromised process cannot rewrite the bundle even if file modes were loosened
by hand later. `unlock`/`lock` exist as one shared helper precisely because an in-place upgrade must
`unlock → rebuild → lock`; without it the next update would silently leave the tree unlocked.

**Rejected alternatives:** (a) `chattr +i` (immutable) — survives root, cannot be applied to a whole
tree usefully, and forgetting to clear it makes every future upgrade fail in a way nobody diagnoses.
(b) An ACL-based scheme (`setfacl`) — needs a filesystem mounted with ACL support and is far harder to
inspect than `ls -l`; plain ownership is auditable at a glance by whoever inherits this. (c) Leaving
`ReadWritePaths=$APP_DIR` and relying only on file modes — the unit is the layer that survives someone
running a well-meaning `chmod -R 777`. (d) `chown -R root:root` with no group — the service could not
read its own bundle. (e) Locking inside Phase 4 before the build — the build must write `dist/` and
`node_modules/`, so the lock has to be the last step. (f) Making `logs/`/`exports/` world-writable
instead of `smt-app`-owned — pointless widening; the service is the only writer.
**Also added:** Phase 5 now runs this release's three idempotent bootstraps (`create-reels-table`,
`add-report-archive-record`, `create-report-output-settings-table`) after the ops migrations.
`drizzle-kit push` creates the tables from the schema but does not generate the single-row
`CHECK (id = true)` on `report_output_settings` or its seed row, so a fresh install otherwise differs
from the dev DB and the settings endpoints return `null` until something writes.

**Touches:** `scripts/lock-app-dir.sh` (new), `setup.sh` (Phase 1 creates
`artifacts/api-server/exports`; Phase 5 runs the three bootstraps; Phase 6 replaces the partial
`chown`/ancestor-walk block with `lock-app-dir.sh lock`, narrows `ReadWritePaths`, adds an optional
`-/srv/smt-reports` for the Module 15b archive; closing message documents `sudo cat CREDENTIALS.txt`
and `lock-app-dir.sh status`). `scripts/package-release.sh` guard list extended so a future prune
cannot drop the lock helper or the three bootstraps.

**Verification:** `bash -n` clean on all three scripts. `status` exercised on this repo (correctly
reports UNLOCKED, `abhishek-atole 775`); the argument guards reject a missing mode and a directory with
no `package.json`. The `chmod -R u=rwX,g=rX,o=` pattern was tested on a scratch tree mirroring the real
shapes: dirs 700/775 → 750, a 755 `setup.sh` → 750 (**still executable**), a 755
`node_modules/.bin/vite` → 750 (**still executable**), a 664 `.ts` → 640 (**not** executable),
symlinks untouched. The three bootstraps were run through the exact invocation setup.sh now uses
(`cd lib/db && npx --no-install tsx src/<name>.ts`) against the dev DB — all three exit 0 as no-ops.
**Not verified — needs a real install:** the privileged `lock`/`unlock` paths never executed here,
because this machine has no passwordless sudo and no `smt-app` user. `chown -R root:smt-app`, the
carve-outs, the `.env`/`CREDENTIALS.txt` re-modes and the ancestor walk are reasoned-and-syntax-checked
only. First run must be watched on the client, or on a throwaway VM, with
`sudo ./scripts/lock-app-dir.sh status` afterwards.
**Known gap:** the Module 15b archive root is admin-configurable but `ProtectSystem=strict` makes every
path outside `ReadWritePaths` read-only, so an archive root other than `/srv/smt-reports` silently
fails to write until someone adds it to the unit and reloads. Flagged in the unit's own comments; a
real fix means either a fixed archive location or a `systemctl edit` step in the admin instructions.
**Also not done:** no `update-client-v2.5.0.sh`. An in-place upgrade of an existing install must now be
`unlock → overlay → rebuild → run the three bootstraps → lock`, and the v2.4.0 update script does
`chown -R "$BUILD_USER"` with no re-lock, so it would leave the tree unlocked. Fresh installs via
`setup.sh` are complete; the update script was not requested and is not written.
**Git:** committed as part of the v2.5.0 release (user asked for the push).

## v2.5.0 release — one commit, public tag, downloadable GitHub Release

**Context:** The working tree had accumulated 96 files of uncommitted work across several sessions
(Module 15b report output, Module 11.4/11.7 reels, notification targeting, device/IP audit, splice
status fix) plus this session's deploy hardening. The user asked to push it as the latest version so a
client can download and run it from the public repo. This was the first commit authorisation in a repo
that had been commit-only-when-asked.

**Decision & why:** One release commit rather than a per-feature split. The features share
schema/route/UI files written in different sessions — a split would have produced intermediate commits
where a route references a table whose schema is not yet committed, i.e. non-building history, which is
worse than one large commit with a thorough body. The body enumerates each feature so history stays
readable. Committed straight to `main` because a branch cannot serve the download path the user asked
for without a merge, and every prior release on this repo went to `main` directly. Tag `v2.5.0`
(annotated) carries the two client-facing behaviour changes in its message — the folder is now
sudo-only and `CREDENTIALS.txt` needs `sudo cat` — so they are visible from `git show v2.5.0` and not
only in the release page. Published a GitHub Release with the tarball **and** its `.sha256` so the
client verifies before executing; the notes lead with the four download/verify/extract/install commands
and state the Chromium-only + secure-context limit plainly, since that is the one place this feature
will look broken to a user who did nothing wrong.
Two untracked-but-unignored files were resolved rather than committed: `*.tar.gz.sha256` and
`update-client-v*.sh` are now gitignored. Checksums belong with the Release, and a per-version updater
inside the next version's tarball only confuses whoever runs the install — no previous updater was ever
tracked, so this codifies existing practice.

**Rejected alternatives:** (a) A feature-split series of commits — non-building intermediates, per
above. (b) A release branch + PR — no second reviewer on this repo, and it delays the download path the
request was about. (c) Committing the `.sha256`/updater files — see above. (d) Leaving `test.txt` (a
stray tracked file, already deleted in the working tree) for a separate cleanup commit — it was already
staged as a deletion and splitting it out adds a commit for nothing.

**Touches:** `.gitignore` (release artifacts + updater scripts), `.env.example` (documents
`REPORT_ARCHIVE_ROOT` as a fallback-only setting and warns that `ProtectSystem=strict` makes any path
outside `ReadWritePaths` read-only). Commit `dce307f`, tag `v2.5.0`.

**Verification:** Pre-push gate all green — api-server `tsc --noEmit` 0 errors and **329 passed / 26
skipped** (33 files); feeder-scanner `tsc` 0 errors and **40 passed** (3 files). Secret scan over
exactly the staged content (not the working tree): the packager's own high-entropy regex, any 32+ hex
run outside the lockfile, JWT-shaped literals, and any staged `.env`/`CREDENTIALS`/key file — all
clean; the `.env.example` diff is comment-only. Pushed `660bcb6..dce307f` to `origin/main` with 0
commits behind. Packaged from the tag: guard passed, secret scan clean, **1.2M / 481 files** (was ~3.5M
/ ~1100). Extracted the actual published tarball and asserted all 16 pruned paths absent, 0 test files
remaining, all 10 required paths present, `setup.sh` and `lock-app-dir.sh` still executable — then ran
**`pnpm install --frozen-lockfile`** in it: **exit 0, "Scope: all 8 workspace projects"**. That last
check also confirms the fix for a real breakage: `artifacts/feeder-scanner/package.json` at the previous
HEAD said `electron: ^42.4.0` while `pnpm-lock.yaml` recorded `^42.10.1` (commit 660bcb6 landed the
lockfile without the manifest bump), so **any client installing from the previous HEAD would have hit
`ERR_PNPM_OUTDATED_LOCKFILE` on setup.sh's first step**. Release verified public and non-draft, both
assets attached, and an anonymous `curl` of the checksum asset returns HTTP 200 with content identical
to the local file.
**Git:** committed and pushed — `dce307f`, tag `v2.5.0`,
https://github.com/Abhishek-Atole/smt-verification/releases/tag/v2.5.0

## Client deploy hygiene, second pass — remove the rest of the non-runtime payload

**Context:** The first prune pass took the release from ~1100 files to 481 by removing the obvious
dev-only trees. The user then asked for a tighter pass: no unused or extra data on the client, "extra
unwanted .md files" called out specifically. Two facts had to be established before deciding anything.
First, **.md files were already at zero** — the only three tracked `.md` files in the repo are
`.dev-docs/changeover-handover-implementation-spec.md`, `.dev-docs/decision.md` and `README.md`, all
pruned in the first pass; `find -name '*.md'` over the published v2.5.0 tarball returns nothing. That
is verified, not assumed, and it means the visible part of the request was already satisfied. Second,
enumerating the remaining 481 files turned up something worse than clutter:
`docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).csv` and `docs/samples/bom-intbuz-r1.1.json`
are **another customer's production BOM**, shipping to every site that installs this release.

**Decision & why:** Same rule as the first pass — a path stays only if `setup.sh`, the systemd unit, or
one of the two builds reads it — but applied to the long tail, and each candidate checked against the
code rather than assumed. 63 more files removed, 481 → 418, 5.3M → 4.7M unpacked.

Three groups are worth recording because "unused" was not the real reason:

*Actively harmful, not merely unused.* `scripts/setup-boot-autostart.sh` installs
`scripts/smt-verification.service` under **the same unit name `setup.sh` writes**, but that unit runs
`User=root` and sets `DB_NAME=smt_verification` — the real database is `smtverification`. A client who
ran it after `setup.sh` would replace a working, sandboxed, `smt-app`-owned service with a root-running
one pointed at a database that does not exist. `scripts/system-restart-recovery.sh` exists only to be
driven by that unit. `scripts/secure-env.sh` is worse in a subtler way: it targets the developer's
four-`.env` layout and its `--harden` mode forces `.env` to `600`, which strips the `root:smt-app 640`
group-read the service reads its environment through (see `scripts/lock-app-dir.sh`) — the service
would fail on next start. `setup-db.sh`, `scripts/install-local.sh` and `scripts/deploy-client.sh` are
older installers that write their own competing unit file. All pruned: `setup.sh` is the only supported
install path, and leaving alternatives next to it invites someone to run one.
`artifacts/api-server/scripts/rebase-audit-chain.ts` is pruned for the same class of reason — it
rewrites every `audit_logs` HMAC, and a tool that can silently re-sign the tamper-evidence chain should
not be one command away on a shop-floor PC.

*Another client's data.* `docs/samples` is reduced to `BOM_IMPORT_EXAMPLE.csv`, the generic import
template. The two Intermittent-Buzzer files are real production data and must not travel between sites;
`dashboard-indexes.sql` was a dev note superseded by `scripts/add-indexes.sql`, which `setup.sh`
actually applies.

*Verified against the tool, not the intuition.* `lib/db/drizzle/` is 31 historical migration snapshots
(424K). `setup.sh` Phase 5 runs `pnpm push` → `drizzle-kit push --config ./drizzle.config.ts`, which
diffs the Drizzle **schema** against the live database and never reads that folder — but this is exactly
the kind of assumption that bricks a fresh install, so it was tested rather than reasoned about: with
`lib/db/drizzle/` moved aside, `push` against an empty scratch database created **39 tables, exit 0**,
including `sessions.splicing_submitted_at`. Also confirmed no runtime migrator exists (no
`migrationsFolder`, no `drizzle-orm/*/migrator` import anywhere in the shipped source).

The rest: `lib/api-spec` (orval codegen input — a dev-time step; no manifest depends on it) and
`lib/shared` (a single `stageOrder.ts` that nothing imports; the one `stageOrder` hit in the API is a
local `getStageOrder`); `lib/db/drizzle.config.js` (stale duplicate of the `.ts` the push script names
explicitly), `query.sql`, `seed-master-lists.ts`; `artifacts/feeder-scanner/electron/` and
`.replit-artifact/` (the client build is `PORT=5173 vite build` — `vite.config` only branches on
`BUILD_TARGET=electron`, which nothing on the client sets); `insert-buzzer-bom.{ts,js}` and the
`vitest.config.ts` orphaned by the first pass's suite prune; the two `infizent-*.bat` Windows launchers
(the client is Ubuntu under systemd); `.gitattributes` and `.gitignore` (the client extracts a tarball,
not a clone — and `.gitignore` additionally names internal spec docs and DB-snapshot/hand-over
filenames that have no business being readable on a client PC); and `backups/.gitkeep` (the generated
`.env` points `BACKUP_DIR` at `/var/backups/$DB_NAME`, which `setup.sh` creates).

`lib/api-zod`, `lib/api-client-react` and `lib/db` **stay** even though `api-zod`'s symbols are never
imported: `artifacts/api-server/package.json` declares `@workspace/{api-zod,db}` and feeder-scanner
declares `@workspace/api-client-react`, and a declared workspace dependency whose package is missing
fails `pnpm install --frozen-lockfile` outright. The completeness guard now pins all four manifests plus
`artifacts/feeder-scanner/index.html` (Vite's entry point) so a future broad prune line cannot take them.

**Rejected alternatives:** (a) Prune only the `.md` files the user named — they were already at zero, so
that would have been a no-op reported as a fix. (b) Keep the operational helper scripts "in case the
client needs them" — the previous entry kept them on exactly that reasoning, and the unit-name collision
and the `.env` 600 regression show the reasoning was wrong; a script that cannot be run safely is not a
spare tool. (c) Keep `lib/db/drizzle/` for disaster recovery — those snapshots reconstruct schema
history, which is a developer concern; a client recovers from `/var/backups/$DB_NAME`, and the tree is
root-owned anyway. (d) Delete the workspace packages that nothing imports (`api-zod`) — breaks
`--frozen-lockfile`, see above. (e) Drop `docs/samples` entirely — `BOM_IMPORT_EXAMPLE.csv` is the
template clients are told to copy. (f) Re-tag or force-push `v2.5.0` with the tightened payload —
rewriting a published tag breaks anyone who already downloaded and verified against the old checksum.

**Touches:** `scripts/package-release.sh` only — the prune list (grouped, each group carrying the reason
it is safe) and the completeness guard. No application code changed. `.dev-docs/decision.md` (this
entry). The published `v2.5.0` asset is deliberately **not** modified.

**Verification:** Packaged from tag `v2.5.0` with the new list: guard "Release contents: complete",
secret scan clean, **418 files / 4.7M** (was 481 / 5.3M), **0 `.md` files**. Diffed the old and new
payloads file-by-file: exactly the 63 intended paths removed, **nothing added**. Then exercised the
pruned payload as a client would, not just inspected it — `pnpm install --frozen-lockfile` **exit 0,
"Scope: all 7 workspace projects"**; `@workspace/api-server run build` **exit 0** (`dist/index.mjs`
5.1mb); `infizent-technology-suite run build` **exit 0** (`dist/public/` emitted); against a scratch
database, `pnpm push` **exit 0 → 39 tables**, ops migrations `0003`/`0004` + `scripts/add-indexes.sql`
applied, all three bootstraps exit 0 with `report_output_settings` holding its single seed row, and
`seed:users` created **6 users**; `generate-license.js` produced a valid activation string; `setup.sh`
and `lock-app-dir.sh` still mode 775 and both pass `bash -n`; every `$APP_DIR/…` and `./scripts/…` path
`setup.sh` references resolves in the payload (the only non-resolving names are the runtime dirs and
files `setup.sh` itself creates: `logs`, `exports`, `artifacts/api-server/exports`, `.env`,
`CREDENTIALS.txt`). Repo gates re-run green: api-server `tsc --noEmit` 0 errors and **329 passed / 26
skipped** (33 files); feeder-scanner `tsc` 0 errors and **40 passed** (3 files). The published v2.5.0
tarball's `sha256sum -c` still reports **OK** — the staged rebuild was moved aside and the original
bytes restored, so the live download and its checksum are untouched.

**Git:** not committed — the working tree holds `scripts/package-release.sh` and this entry, pending the
user's call on whether the tightened payload ships as a re-cut `v2.5.0` asset or a new `v2.5.1`.

## Override password: accept any active supervisor/QA (issue 1a)

**Context:** When a changeover's Splicing workflow locks (RETRY_LIMIT = 5 failed scans on one step), the
operator must get a supervisor or QA to type their password into the override panel, which POSTs to
`/api/auth/verify-override`. Operators reported that a correct password was "not accepted". Root causes
found in the live code: (1) `verify-override` ran `findFirst({ where: role })` — it picked **one
arbitrary** account of the toggled role (no `order_by`, no `is_active` filter), so with more than one
supervisor/QA only whichever row Postgres returned first ever worked; (2) a correct QA password failed
whenever the panel was left on the default "supervisor" role (and vice versa) — the password was compared
against the wrong account's hash; (3) `verify-override` shared the login per-IP rate-limit bucket
(20/15 min across logins **and** overrides), so mid-shift a legitimate override could be 429'd and the
panel rendered the bare `rate_limit_login` body as if the password were wrong.

**Decision & why:** An override is approved by **any active supervisor or QA** whose password matches —
not by an arbitrary single account of the toggled role. `verify-override` now selects all `is_active`
users with `role IN ('supervisor','qa')`, `bcrypt.compare`s the supplied password against each, and on a
match reports **who actually approved** (`approverName`, real `approverRole`) so the audit trail names the
person. The client's Supervisor/QA toggle becomes a hint about who is expected, not a filter that makes
the other role's password fail. `verify-override` also moved off the shared login bucket onto its own
`overrideLimiter` (15/15 min/IP, `middleware/rateLimiters.ts`) so legit overrides aren't collateral of
login traffic; its 429 now returns a human `message` and the Splicing panel prefers `body.message` when
surfacing a rejection instead of showing the opaque code. An override still requires an authenticated
session (`attachActor, requireAuth`) and is per-IP capped, so it is not an unthrottled password oracle.

**Rejected alternatives:** (a) Keep role-filtered matching but add an approver picker (username field) —
more explicit but pushes the "which account is it?" burden onto a time-pressured operator and needs a UI
change; the user chose "any active approver". (b) Check the toggled role only, deterministically — still
rejects a QA password when the panel says supervisor; the guesswork the user reported is exactly this.
(c) Leave `verify-override` on the shared login limiter — the 429-as-wrong-password confusion is part of
the bug; separate bucket is the fix.

**Touches:** `artifacts/api-server/src/routes/auth.ts` (verify-override matcher; `and`/`inArray` import),
`artifacts/api-server/src/middleware/rateLimiters.ts` (new `overrideLimiter`),
`artifacts/api-server/src/app.ts` (route `verify-override` to `overrideLimiter`),
`artifacts/feeder-scanner/src/feeder/pages/Splicing.tsx` (error surfacing prefers `body.message`).

**Verification:** api-server `tsc --noEmit` 0 errors; full api-server suite **329 passed / 26 skipped**
and feeder-scanner **40 passed**. security-hardening's verify-override cases were rewritten to the new
contract (they previously mocked the old single-`findFirst` lookup): approves across a role-toggle
mismatch, rejects an empty approver set and a wrong password, 400 on an invalid role before any DB hit,
429 from its own bucket, 403 without the CSRF header. Live smoke against the rebuilt API confirmed the
behavior the fix targets: a QA's correct password POSTed with `role:"supervisor"` returned
`200 { valid:true, approverName:"Smoke QA", approverRole:"qa" }`, and a wrong password returned 401.

**Git:** not committed.

## Changeover splice-workflow lock persists server-side (issue 1b)

**Context:** The Splicing workflow's lockout — `workflowLocked`, `retryCounts`, `workflowFailure` — was
pure React `useState`, written nowhere. Logging out and back in (or reloading) remounted the screen
unlocked, so an operator could keep scanning after 5 failures with no supervisor, and the override gate
was effectively bypassable. User observed "after logout and login it gets restarted" and wants that to
stop; chose "persist per session (server)".

**Decision & why:** Add a `splicing_lock_state` table (one row per `sessions.id`): `locked`, the locking
step's `step/code/message/feeder_number`, a `retry_counts` jsonb mirroring the client's per-step counts,
`locked_at`, `updated_at`. Three routes on the sessions router, gated like the splice POST (operator must
own the changeover via `requireLegacySessionOwnership`, privileged roles pass): `GET
/sessions/:id/splice-state` (restore on mount), `POST /sessions/:id/splice-failure` (server increments
that step's count and locks when it crosses RETRY_LIMIT=5; the first step to cross wins the lock, later
failures keep counting but never overwrite what it is locked on), `POST /sessions/:id/splice-clear`
(`mode=override` unlocks and zeroes only the failed step; `mode=save` resets every step after a recorded
splice). The Splicing client reads the state once on mount and re-enters the locked overlay, posts each
failure, and clears on a successful override or save — so a reload or logout+login can no longer silently
clear a lock the supervisor/QA has not overridden. Server is authoritative when reachable; the client's
local `shouldLock` remains the offline fallback. `setup.sh` creates the table via `drizzle-kit push`,
same as every other schema change, so a client install/upgrade picks it up automatically.

**Rejected alternatives:** (a) Persist only in `localStorage` — survives logout/login on one PC but is
bypassable by clearing browser data or moving to another terminal; user rejected browser-only. (b) Store
lock columns directly on `sessions` — wider hot row for a concern only Splicing reads; a dedicated table
keeps it off the session's update path. (c) Persist the lock but not the per-step counts — a reload after
4 failures would still dodge the threshold; the counts are cheap to mirror and make the control real.

**Touches:** `lib/db/src/schema/sessions.ts` (new `splicingLockStateTable`),
`artifacts/api-server/src/routes/sessions.ts` (three routes),
`artifacts/feeder-scanner/src/feeder/pages/Splicing.tsx` (restore-on-mount effect, persist on failure,
clear on override/save, `postSpliceLock` helper). DB table to be created on dev via `drizzle-kit push`.

**Verification:** api-server + feeder-scanner typecheck 0 errors; full suites green (api-server **329
passed / 26 skipped**, feeder-scanner **40 passed**). The `splicing_lock_state` table was created on the
dev DB (additive DDL matching the drizzle definition — `drizzle-kit push` wanted a TTY over a pre-existing
schema-name conflict unrelated to this table, so the exact table SQL was applied directly; clean-client
push is unaffected). Live smoke of the three routes (temp qa on the rebuilt API, session 59): `POST
splice-failure` incremented `retry_counts` 1→5 and set `locked:true` on the 5th with the locking
step/code/message; `splice-clear mode=override` unlocked and zeroed only that step while a second step kept
its own count; `mode=save` reset everything; `GET splice-state` returned the persisted state on every
read-back. Smoke users, lock rows and the scratch server were removed afterwards.

**Git:** not committed.

## Query cache cleared on logout so operators never see another user's sessions (issue 2a)

**Context:** An operator dashboard "sometimes" showed every completed session. The sessions-list query
key is a **static** `["/api/sessions"]` — it carries no user identity — and `logout()` never cleared the
React Query cache. Logout is a client-side navigation (wouter), not a full reload. So when a
QA/supervisor (who legitimately sees all sessions) logged out on a shared terminal and an operator logged
in, the operator's dashboard mounted and read the cached all-sessions payload (fresh for up to the 30 s
`staleTime`, and stale-while-revalidate keeps showing old data during a background refetch) — the "all
completed sessions" symptom, intermittent exactly like a cache hit. Server-side scoping (`GET /sessions`
filters non-privileged roles to owned changeovers) was never even reached for that operator.

**Decision & why:** Clear the React Query cache at the start of logout. `QueryClientProvider` already
wraps `AuthProvider`, so `logout()` (inside `AuthProvider`) calls `useQueryClient().clear()` before
dropping the user state. After a logout, no server-state from the previous user can leak to the next; the
next login refetches cold, and every list query (sessions, BOMs, splices, dashboards) is rebuilt for the
actual logged-in user. This is the minimal fix for the cross-user leak and needs no query-key rework.

**Rejected alternatives:** (a) Key every query by `user.id` — invasive across the generated API client
and pointless once the cache is cleared on the only cross-user boundary (logout). (b) Clear only
`["/api/sessions"]` — the leak is not limited to that key (any user-scoped query with a static key leaks);
a blanket clear is simpler and safer. (c) Force a full page reload on logout — masks the issue by throwing
away the SPA, heavier than clearing one in-memory cache.

**Touches:** `artifacts/feeder-scanner/src/context/auth-context.tsx` (`useQueryClient` import, hook in
`AuthProvider`, `queryClient.clear()` in `logout`).

**Verification:** api-server + feeder-scanner typecheck 0 errors; full suites green (as above). The
behavior is structural: `logout()` now calls `queryClient.clear()` before dropping the user, so on a shared
terminal the next login refetches every list for the actual user instead of reading the previous user's
cached `["/api/sessions"]` payload (the static-key leak that caused the "sometimes all completed sessions"
symptom).

**Git:** not committed.

## Session ownership → strict changeover_operators join (issue 2b)

**Context:** Reported alongside issue 2a. The server scoped an operator's list to `changeover_operators`
membership **or** the legacy `sessions.operator_name == actor.name` arm. Live-DB confirmation resolved the
question the design was held on: `sessions.operator_name` stores the **employee_id** (29/29 non-deleted
rows match a user's `employee_id`; **0** match a display `name`), so the `operator_name == actor.name`
(display-name) comparison could **never** match — it was inert dead code that neither granted nor leaked
access. Duplicate display names exist among operators (`Integration Operator` ×3, `Suraj Gurav` ×2) but
are irrelevant to the arm because `operator_name` is not a name. Every non-deleted session already has an
accepted `changeover_operators` owner (0 orphans), and the named operator is an accepted owner on all of
their own sessions (engineer1 22/22, 4849 5/5, 4847 2/2).

**Decision & why:** Remove the dead `operator_name == actor.name` fallback everywhere an operator's
ownership is decided and rely on the `changeover_operators` join only (creator or accepted handover). This
is behavior-neutral on the live DB (the arm never matched) but removes a trap: if `operator_name` ever
starts holding display names, the arm would silently cross-show between operators who share a display
name. Touched sites: `requireLegacySessionOwnership`, `GET /sessions`, `GET /sessions/latest`, the
handover authorization, and the `GET /sessions/:sessionId` detail guard — all now join-only, with the
misleading "keyed on display name" comments rewritten. No backfill migration is needed: 0 orphan sessions
and the named operator already holds accepted ownership everywhere.

**Rejected alternatives:** (a) Keep the name arm — it is dead code today and a latent duplicate-name
cross-show if the data ever shifts to display names; the user chose strict join. (b) Backfill
`changeover_operators` from `operator_name` before dropping the arm — unnecessary: the introspection
showed 0 orphans and full named-operator membership, so there is nothing to migrate. (c) Compare
`operator_name` to `actor.username` instead — that would be the *correct* identifier (both are
employee_ids), but with 0 orphans no operator depends on it today, so it would add a second, redundant
access path for no current benefit.

**Touches:** `artifacts/api-server/src/routes/sessions.ts` (five sites: ownership helper comment+body,
`GET /sessions` where-clause, `GET /sessions/latest` where-clause, handover authz, `:sessionId` detail
guard). `.dev-docs/decision.md` (this entry).

**Verification:** api-server `tsc --noEmit` 0 errors; full api-server suite **329 passed / 26 skipped**,
feeder-scanner **40 passed**. DB introspection: users table, duplicate-name census, operator_name
vs employee_id/name match counts, per-operator accepted-owner membership, orphan count — all as quoted
above. Live smoke (temp qa on the rebuilt API) re-confirmed GET /sessions scoping shape and that a
privileged role passes; smoke users and lock rows removed afterwards.

**Git:** not committed.

## browserslist → ^4.28.7 override (Dependabot: 2 high alerts)

**Context:** Two high-severity Dependabot alerts targeted `browserslist` (resolved 4.28.2 in the tree).
`browserslist` is a build-time dependency only (vite/babel target resolution); it does not ship in any
runtime bundle, so the blast radius is the build, not the running server.

**Decision & why:** Add `"browserslist": "^4.28.7"` to root `package.json` `pnpm.overrides` and land it
with `pnpm update browserslist -r`, per the established overrides workflow (overrides go in root
package.json, not pnpm-workspace.yaml). It resolved to **4.28.8** — one version across the whole tree, at
or above the 4.28.7 alert floor. Chose a caret range over a pin so patch bumps within 4.28.x flow without
another override edit.

**Rejected alternatives:** (a) Pin `4.28.7` exactly — unnecessarily rigid for a build-time tool with a
clean patch line; the caret already floors the alert. (b) Bump only the direct dependents — the alert is
against the transitive `browserslist` itself, so an override is the correct single lever.

**Touches:** `package.json` (`pnpm.overrides`), `pnpm-lock.yaml` (regenerated). No source changes.

**Verification:** override recorded in `pnpm-lock.yaml` (`browserslist: ^4.28.7`), resolves to 4.28.8 at
all sites, no duplicate versions. Renderer `vite build` (feeder-scanner) succeeds; the dynamic/static
import and chunk-size warnings are pre-existing and unrelated. The pnpm peer-dependency warnings
(vitest/esbuild/electron-builder) are pre-existing and not introduced by this change.

**Git:** not committed.

## Report APIs not calling properly + final PDF formatting

**Context:** The Analytics & Reporting page and both export paths were broken end-to-end.
`services/reportApi.ts` issued every request with a bare `fetch()` and **no `credentials: "include"`** —
the `main.tsx` fetch patch injects only the `X-Requested-With` CSRF header, not the auth cookie — so all 11
analytics GETs plus the export POST and the history GET 401'd against `requireRole("qa","supervisor","admin")`.
The export POST (`/api/reports/export/:reportType`) wrote the file to server disk and returned a JSON
`filePath`; `reports.tsx` then `alert()`'d that server-side path, which the browser can never open — no
download/stream endpoint existed anywhere. BOM Excel export (`bom-report.tsx` → `/api/reports/export/bom`)
hit a route whose `validReportTypes` list had no `"bom"`, so it 400'd (and also omitted credentials). On the
shipped server PDF (`GET /sessions/:id/report/pdf`), the header ID box printed a literal `PAGE 1 OF 1` while a
real running counter `_pageNum` was already tracked and used in the footer, and the table legend printed a
literal `Mode: AUTO STRICT — exact match only` even for MANUAL sessions, though `getModeLabel()` already
computed the correct `Mode: AUTO|MANUAL — STRICT`.

**Decision & why:**
- **reportApi.ts:** add `credentials: "include"` to all 13 calls (11 GETs, export POST, history GET). This is
  the single root cause of "APIs not calling proper" — the cookie is required by the role gate.
- **Export delivery (user-chosen: stream in same response):** `res.download()` the generated file with a
  sanitized `Content-Disposition` filename, and move the metadata the UI showed (`recordCount`, `queryTimeMs`)
  onto `X-Record-Count` / `X-Query-Time-Ms` headers. File is still persisted + recorded for history. Client
  `exportReport` now returns `{ blob, fileName, format, recordCount }` and `reports.tsx` triggers a real blob
  download instead of alerting a path.
- **BOM export (user-chosen: add server handler):** add a `"bom"` case to the export route keyed by `bomId`
  (not date filters); it pulls live `bom_items` (excluding soft-deleted) and flattens to the UI's columns, then
  flows through the same `res.download()` path. Added `credentials: "include"` to the BOM client call.
- **Server PDF:** replace `PAGE 1 OF 1` with `PAGE ${_pageNum}` (the counter already maintained) and replace the
  hardcoded legend mode string with `getModeLabel()` so MANUAL sessions read correctly.

**Rejected alternatives:** (a) A separate `GET /reports/download/:id` endpoint — heavier (two round-trips, more
surface) with no benefit for the single-shot export the UI does; the user chose single-response streaming.
(b) Point BOM export at the existing BOM API + generate xlsx client-side — diverges from the server-consistent
export path; the user chose a server `bom` handler. (c) Injecting `credentials` globally in the `main.tsx` fetch
patch — too broad a blast radius (touches every fetch in every portal); the targeted per-call fix matches how
`lib/api.ts` already opts in. (d) Fixing the dead client `exportPDF` off-by-one column coloring and 168mm width
(session-report.tsx) — deferred: that function is unreachable dead code (the PDF button calls `exportServerPdf`);
flagged, not touched, per surgical-change discipline.

**Touches:** `artifacts/feeder-scanner/src/services/reportApi.ts` (13 calls + `ExportResult` shape),
`artifacts/feeder-scanner/src/pages/reports.tsx` (`handleExport` blob download),
`artifacts/feeder-scanner/src/pages/bom-report.tsx` (credentials),
`artifacts/api-server/src/routes/reports.ts` (`bom` type + handler, `res.download` response, imports),
`artifacts/api-server/src/routes/sessions.ts` (PDF `_pageNum` + `getModeLabel`).

**Verification:** `tsc --noEmit` clean for both api-server and feeder-scanner. api-server tests 329 passed /
26 skipped (33 files); feeder-scanner tests 40 passed (3 files). Not runtime-verified against the live server —
the API service still needs a restart to pick up the rebuilt bundle before a manual export smoke test.

**Git:** not committed.

## Single active changeover + staged workflow (splice-submit start gate & FIFO close)

**Context:** Reported live bug: two changeover sessions can run at once — the second one started *overrides*
the first. Verified root cause: `POST /sessions` only enforced **"at most 2 active per line"** (Module 2.1),
counting every non-`completed`/`cancelled` session by `lineName`, so nothing stopped a second changeover while
the first was mid-flight; the newest session then won the UI's active slot and the first was orphaned.

**Decision & why (requirements confirmed via AskUserQuestion):** one changeover at a time, globally.
- **BLOCKING statuses** = `active, pending_qa, qa_in_review, qa_confirmed, active_splicing` (mid operator/QA
  work). A session in one blocks starting the next.
- **Unlock point** = `splicing_pending_qa` (operator submitted splicing to QA). Once reached, the next
  changeover may start while QA reviews. Matches the requested workflow exactly.
- **FIFO close** = an earlier changeover (smaller id) must reach a terminal status (`completed`/`cancelled`/
  `incomplete`) before a later one may be completed.
- Applies to **all session types** (normal, Trial skip-BOM, Free Scan).

Implemented two guards via a shared helper (`session-guards.ts`): (1) `POST /sessions` now 409s if
`findBlockingSession()` finds any non-deleted session in a BLOCKING status — message names the blocking
changeover + `blockingSession` payload; (2) the two completion paths — the no-splice direct PATCH close in
`sessions.ts` and the QA 200% splicing close in `verification.ts` — 409 if `findEarlierUnfinished(id)` finds
an older open session. `findEarlierUnfinished` matches the known *open* statuses positively (not `NOT IN`
terminal) so legacy NULL/free-text status rows never block. `cancelled`/`incomplete` transitions are NOT
gated so a stuck session can always be cleared to unblock. NewSession surfaces the blocking 409 as a
persistent banner. Existing overlapping rows on the client are reconciled manually after deploy (ops step).

**Rejected alternatives:** (a) Per-line/per-operator single-active — user chose **global**; per-line already
failed. (b) Unlock only after full QA completion — would idle the operator waiting for QA; user chose the
`splicing_pending_qa` unlock. (c) DB partial-unique-index backstop
(`WHERE status NOT IN (splicing_pending_qa, completed, cancelled, incomplete)`) — would fail to create on the
client DB's existing overlapping pair and needs a destructive pre-clean; code guard resolves the
single-operator case; deferred as future hardening. (d) Rearchitecting the two session-context providers /
`verification/sessions/active` — unnecessary: with the guard in place a second blocking session cannot exist.

**Touches:** `artifacts/api-server/src/routes/session-guards.ts` (new: BLOCKING/TERMINAL/UNFINISHED sets,
`findBlockingSession`, `findEarlierUnfinished`), `artifacts/api-server/src/routes/sessions.ts` (START gate
replacing Module 2.1 count; FIFO gate on the no-splice PATCH close), `artifacts/api-server/src/routes/verification.ts`
(FIFO gate on the splicing QA close), `artifacts/feeder-scanner/src/feeder/pages/NewSession.tsx` (409 banner +
`blockingSession` parsing), new `artifacts/api-server/src/__tests__/integration/single-active-changeover.test.ts`
(6 tests). Scratch DB `smtverification_test` created + schema pushed to run the integration file.

**Verification:** api-server + feeder-scanner `tsc --noEmit` clean. api-server default suite **329 passed / 32
skipped** (integration gated). New integration file run against the isolated scratch DB: **6 passed** (create
with no blocking → 201; create while `active` exists → 409 naming it; create allowed when the only open
session is `splicing_pending_qa`; later changeover cannot complete while an earlier is open → 409; earlier
closes first then later closes → both 200; create allowed once all terminal). feeder-scanner suite **40
passed**. Not yet runtime-verified against the client (deploy + two-browser smoke pending).
**Git:** not committed.
## Single-active changeover — scope corrected from GLOBAL to PER LOGIN

**Context:** After deploying the global single-active changeover rule, the user asked "so the individual
login can start only one session, correct?" — which revealed the intended scope was **per login**, not
global. The global rule would have blocked a second operator on a different line from running a changeover
while the first operator's session was open, which is not what the factory does.

**Decision & why:** Re-scope both guards to the actor who **owns** the session, using the app's existing
accepted-ownership model (`changeover_operators` membership — creator or accepted handover co-owner; the
same join the scoped session list / latest / detail reads already use).
- **Start gate (`findBlockingSession(actorId)`, `POST /sessions`):** a login may start a new changeover only
  when *they* own no session in a BLOCKING status. A different login on another line is **not** blocked.
- **FIFO close (`findEarlierUnfinished(sessionId)`, unchanged signature):** the earlier session now must
  **share an accepted owner** with the session being closed — so one login's changeovers close oldest-first
  without coupling to another login's independent lines. Both completion sites (no-splice PATCH close and the
  QA 200% close) are unchanged except through the re-scoped helper.
- Statuses still matched positively (BLOCKING / UNFINISHED sets) so legacy NULL-status rows never block.
- Message reworded: "You already have a changeover in progress (#…). Submit its splicing to QA before
  starting the next one." The NewSession banner from the prior entry is reused as-is.

**Rejected alternatives:** (a) Keep GLOBAL — rejects a second operator running a parallel line; user's
question showed that is wrong. (b) Scope by line/machine — user chose per-login, not per-line. (c) Key the
start gate on the `creator` role only (not accepted co-owners) — would let a handover recipient also start a
fresh session while holding the handed-over one (double responsibility); accepted-ownership mirrors how the
app already scopes session access. Note: because ownership persists for the sender after a handover, a
sender who hands off mid-active still counts the handed session until it is terminal — flagged as a possible
future refinement if shift handovers need the sender freed earlier.

**Touches:** `artifacts/api-server/src/routes/session-guards.ts` (`findBlockingSession(actorId)`,
owner-scoped `findEarlierUnfinished`; joins `changeover_operators`), `artifacts/api-server/src/routes/sessions.ts`
(create gate passes `req.actor.id` + message). Integration test
`single-active-changeover.test.ts` extended to 8 tests (adds: different login may start while A's active;
B's session closes while A's earlier session is open).

**Verification:** api-server `tsc --noEmit` clean. Integration file vs isolated scratch DB **8 passed**;
api-server default suite **329 passed / 34 skipped**. Not yet re-deployed at time of writing.
**Git:** not committed.
## Report approvals show login/username — store the operator's real name at creation

**Context:** The changeover report's Approvals & Sign-off (on-screen + PDF) printed usernames under
OPERATOR/QA/SUPERVISOR. Root cause, verified in code + dev data: the report reads the stored columns
verbatim (`buildSessionReportPayload` legacy branch → `operatorName: session.operatorName` etc.; PDF
`drawApprovals` renders them), and at creation the operator column was filled with the **login** —
`auth-context.tsx` sets `user.name = session.username`, New Session sent `operatorName = user.name`, so
`sessions.operator_name` held the employee id/login ("4849", "engineer1"). QA/Supervisor held whatever was
chosen from the Approvers roster (the real engineer names). Dev sample: session operator_name `engineer1` /
`4849` while users.name = `Supervisor 1` / `Suraj Gurav` and users.employee_id = the login.

**Decision & why (confirmed via AskUserQuestion):** store the operator's REAL name going forward; QA and
Supervisor keep the Approvers-roster engineer name; applies to both the report and the PDF (both read the
stored columns, so fixing the stored value fixes both).
- Server `POST /sessions` now resolves the operator of record from `users.name` by the **actor id** (the
  person who started the changeover is always the operator) and stores that instead of the body's
  `operatorName` (which the client fills with the login). Supervisor/QA names are unchanged (roster names).
- Chosen over "resolve at render": the user picked store-the-real-name, not a render-time remap, so existing
  sessions keep their stored value (see ops note below for backfilling if wanted).

**Rejected alternatives:** (a) Render-time lookup (map stored login → users.name) — fixes old + new reports
but leaves the stored column wrong and adds a users join on every report; user did not pick it. (b) Change
`auth-context` so `user.name` = real name — broader blast radius (Signed-in-as label, client identity
semantics) for a value the server can resolve at the one write site.

**Touches:** `artifacts/api-server/src/routes/sessions.ts` (create route resolves + stores `users.name` for
the operator), integration test `single-active-changeover.test.ts` (asserts stored operatorName = actor's
users.name, overriding the body value).

**Verification:** api-server `tsc --noEmit` clean; integration file vs isolated scratch DB **8 passed**;
api-server default suite **329 passed / 34 skipped**. Not yet deployed.
**Git:** not committed.
## AUTO_LEGACY serial order — sort BOM items by sr_no (numeric), not DB row order

**Context:** User asked which sequence the changeover flow uses — the BOM sequence or random. Verified: AUTO
mode lets the operator scan any feeder in any order (by design); AUTO_LEGACY auto-advances "serially in BOM
order", but it loads feeders from `GET /api/bom/:id`, which returned `bom_items` with **no ORDER BY** — i.e.
raw DB insertion/row order. Real dev data (BOM id 3) proved the mismatch: feeder `YSMF020` (sr_no `00`, the
BOM's first feeder) was returned 13th, interleaved after YSMF021–032, because it was inserted later. So the
serial scan order was deterministic but NOT the intended BOM sequence, and would drift if items were edited.

**Decision & why (confirmed via AskUserQuestion):** order by the BOM item's sequence number (`sr_no`)
**numerically**, applied at the single source `GET /api/bom/:id`. AUTO_LEGACY then auto-advances in the true
BOM order (sr_no `00` first). Numeric sort matters: sr_no is text and a plain text sort is wrong
(`1 < 10 < 2`); `bom-comprehensive.ts` already casts `sr_no` to integer elsewhere. Implementation: drizzle
`.orderBy(sql\`CASE WHEN sr_no ~ '^[0-9]+$' THEN sr_no::integer ELSE 2147483647 END ASC, id ASC\`)` — numeric
rows in sequence, blank/non-numeric sunk last, stable by id. Verified on BOM id 3: returns exactly
YSMF020(00), 021…032, 134…149.

**Rejected alternatives:** (a) Order by `feeder_number` text — lexicographic gives F1,F10,F11…, usually not
the intended order. (b) Sort only in the Loading screen — other BOM listings would stay in insertion order;
user chose the single server source. (c) Leave as DB row order — user confirmed wrong for BOMs not inserted
in sequence. Note: the identical items-fetch in `PATCH /bom/:id` (editor echo) was left unordered — cosmetic,
surgical scope.

**Touches:** `artifacts/api-server/src/routes/bom.ts` (`GET /bom/:bomId` items query gains the numeric sr_no
`.orderBy`).

**Verification:** api-server `tsc --noEmit` clean; the same ORDER BY SQL run against dev returns BOM id 3 in
exact sr_no sequence; api-server default suite **329 passed / 35 skipped**. Not built/deployed (deploys paused
by the user; part of the pending batch).
**Git:** not committed.
## Splicing — new-spool LOT CODE becomes optional (operator may skip)

**Context:** Walking the splice flow against the user's mental model (feeder-in-BOM → old-spool BOM match → new-spool BOM match → lot code), the lot step was the only mismatch: Splicing forced a lot code (empty rejected client-side; server returned `400 MISSING_LOT_CODE`) while the Loading step allowed "ENTER=SKIP". User picked (c): allow a true skip — record the splice without a lot code and stop rejecting server-side.

**Decision & why:** Make the new-spool lot code optional end-to-end.
- **Server** (`POST /sessions/:id/splices` STEP 5): a missing lot code no longer returns `400 MISSING_LOT_CODE`; it pushes `NEW_SPOOL_LOT_CODE_MISSING` onto `validation_warnings` and records the splice with `new_spool_lot`/`new_spool_lot_code` null. Audit + response messages show `LOT: SKIPPED` instead of an empty/null. The splice record + QA 200% flow are unaffected (null lot is fine — `splice_records.new_spool_lot` is nullable).
- **Client** (`Splicing.tsx` Step 4): added a **"Skip Lot Code"** button next to Capture; the confirm summary and help text mark the lot as optional / skipped. Skipping sets lot to "" (client already sends `newLotCode || null`). Manual capture and auto-scan behavior unchanged.
- Tradeoff acknowledged: the lot code feeds the report and lot-traceability, so a skipped lot is an explicit operator choice (flagged as a warning), not an accident.

**Rejected alternatives:** (a) UI-skip but server still requires — would show a false success then reject. (b) Keep lot required — user chose to allow skip.

**Touches:** `artifacts/api-server/src/routes/sessions.ts` (STEP 5 no longer rejects; warning + `newLotLabel` "SKIPPED"), `artifacts/feeder-scanner/src/feeder/pages/Splicing.tsx` (Skip Lot Code handler/button, optional labels, confirm + help text).

**Verification:** api-server + feeder-scanner `tsc --noEmit` clean; api-server default suite **329 passed / 36 skipped**; feeder-scanner **40 passed**. No test asserted the removed `MISSING_LOT_CODE`. Not built/deployed (deploys paused).
**Git:** not committed.
## BOM MPN4..MPN8 — client now verifies every MPN the BOM allows (was capped at 3)

**Context:** User reported the BOM editor lets you add up to 8 MPNs but verification only used the first
three. Verified: the server always matched all 8 (`verifyMPN` sessions.ts:142 for Loading, `verifySpliceMpn`
sessions.ts:200 for splicing), but the CLIENT capped at 3 — `buildCandidates` in `mpnUtils.ts` read only
mpn1..3 (+ internal id), which feeds AUTO Loading scanning/alternate selection and the legacy-splice
candidates; and `Splicing.tsx findMatch` + `SpoolField` were typed to mpn1..3 + internal id. So a valid
alternate in mpn4..8 was offered/never accepted on screen even though the server would accept it.

**Decision & why (confirmed via AskUserQuestion: Loading + Splicing, classification unchanged):**
- `mpnUtils.buildCandidates` iterates `mpn1..mpn8` (+ `make1..8`) so AUTO Loading offers/scans all of them.
  Internal part number handling unchanged (full value + tokens last).
- `Splicing.tsx`: `BomLine` + `normalizeBomLine` now carry mpn4..8; `findMatch` compares the scanned spool's
  recognised value(s) against ALL target MPNs (`mpn1..mpn8` then internal id, primary-first) instead of the
  old per-field mpn1..3 compare — so an old/new spool equal to MPN4..8 is accepted. A scanned spool label
  never carries MPN4..8 keys, so barcode extraction falls back to the raw label text via `spoolFieldValue`.
- Classification is unchanged: MPN1 = verified/primary; MPN2..8 = alternate. `ActiveSession` amber "▲" accent
  extended to mpn2..8. The dead client PDF (session-report.tsx) left untouched.
- New unit test `mpnUtils.test.ts` locks MPN1..8 emission + snake_case keys + internal-id tokens.

**Rejected alternatives:** (a) Loading-only — user chose both. (b) Leave per-field findMatch and just widen
types — would still never match MPN4..8 (labels don't carry those keys); the union compare is what makes it
work. (c) Rewriting spool-label parsing to carry 8 fields — unnecessary; labels hold one part value.

**Touches:** `artifacts/feeder-scanner/src/utils/mpnUtils.ts` (buildCandidates 1..8),
`artifacts/feeder-scanner/src/feeder/pages/Splicing.tsx` (BomLine/normalize mpn4..8, findMatch union over
TARGET_FIELDS, FIELD_LABELS, spoolFieldValue helper, removed SpoolField/getFieldValue),
`artifacts/feeder-scanner/src/feeder/pages/ActiveSession.tsx` (alternate accent mpn2..8),
`artifacts/feeder-scanner/src/utils/__tests__/mpnUtils.test.ts` (new, 3 tests).

**Verification:** feeder-scanner `tsc --noEmit` clean; renderer suite **43 passed** (was 40; +3 new). Server
unchanged this item. Not built/deployed (deploys paused).
**Git:** not committed.
## Report saving broken by legacy `reports` table drift — reconcile DB to ORM (2026-09-08)

**Context:** User reported "report saving stage in the admin path not working properly". Reproduced against the
live dev API: `POST /api/reports/export/bom` (supervisor) returned **500 "Failed to export report"** while the
file itself was written under `exports/reports/`. Every aggregate report type (fpy/oee/bom/component/…) shares
this one export endpoint. Direct SQL reproduced the exact DB error — `column "query_time" of relation "reports"
does not exist` — i.e. the drizzle `reportsTable` insert (sessions.ts route) references `query_time`, which the
real `reports` table does not have. Root cause traced to two conflicting historical definitions of `reports`:
`0002_smooth_stone_men.sql` created an OLD shape (`query_execution_time`, `file_size`, `session_id`/`bom_id`
NOT NULL, `filters json`); the later `0006_add_reporting_tables.sql` declares the ORM shape (`query_time`,
`filters jsonb default {}`, nullable session/bom) but used `CREATE TABLE IF NOT EXISTS`, so it silently skipped
wherever 0002 had already run. The drizzle reconciling migration referenced in the meta snapshots
(`0004_spicy_diamondback`) was never applied (its .sql is absent). `report_exports` was correctly reconciled
earlier; only `reports` drifted. Per-session PDF (`GET /sessions/:id/report/pdf`) was unaffected — 200, 107 KB.
Server archive write also verified working (enable archive → PDF → file at `<root>/2026/09/session/…`).

**Decision & why (confirmed via AskUserQuestion: reconcile DB table to ORM):** the drizzle schema is the
canonical target — fresh installs already build `reports` correctly via `drizzle push` — so existing databases
must be upgraded to match it, not the schema demoted to the legacy 0002 shape. New idempotent ops migration
`migrations/ops/0006_reconcile_reports_table.sql` (matching the ops/0005 convention: "only for upgrading
EXISTING databases", safe to re-run) drops legacy-only `file_size`/`query_execution_time`, adds
`query_time integer DEFAULT 0`, lifts NOT NULL from `session_id`/`bom_id`, sets the ORM column defaults, and
casts `filters` json→jsonb with default `'{}'`. No TypeScript change — the ORM and export handler were already
correct and stay untouched.

**Rejected alternatives:** (a) Rewrite `reportsTable`/handler to the legacy 0002 columns — bakes a wrong shape
into new installs (drizzle push generates from the schema). (b) Drop the reports/report_exports history insert
entirely and only stream the file — simplest, but loses export history. (c) A one-off dev ALTER without a
committed script — the client and any other existing DB would stay broken.

**Touches:** `migrations/ops/0006_reconcile_reports_table.sql` (new, idempotent). No code files.

**Verification:** applied to the dev DB twice (idempotent) — `reports` now matches the ORM (query_time,
jsonb filters, nullable session/bom). Re-ran the previously-failing export: BOM xlsx 200 (8,378 bytes,
record_count 24, query_time populated); `reports` row id=1 and `report_exports` id=1 written; history GET
returns it. Smoke across bom csv/pdf, component xlsx, fpy pdf all 200. Typecheck + api-server suite clean.
**Git:** not committed. Client DB not yet migrated (client unreachable) — apply the same script there on deploy.
## Admin User & Device Edit — build out missing edit operations + self/last-admin guard (2026-09-09)

**Context:** User reported the Admin dashboard needed a proper "edit user" and "edit device" option and proper
operations. Verified in the renderer: User Management had Create/Reset PW/Enable-Disable/Delete but no way to
change an existing user's name, role, or login; Access Control→Devices had Add/Block/Delete but no way to fix a
device's type/name/allowed IP/MAC — the invalid-IP badge even instructs "edit and re-save", with no Edit button.
Server PATCH routes already supported most fields (`admin.ts` PATCH /users/:id name/role/isActive; PATCH
/devices/:id full set + isValidIpOrCidr re-validation). Confirmed via AskUserQuestion: (1) Employee ID (login)
is editable, (2) add a self + last-admin lock-out guard.

**Decision & why:**
- **Server `PATCH /users/:id`**: additionally accepts `employeeId`, trimmed ≤255; uniqueness enforced app-side
  (case-insensitive `upper(employee_id)` excluding self) → 409 `conflict_employee_id`. `role` edits also sync
  `user_type` (create sets both; role edits had drifted). Guards before applying: an admin may not disable/demote
  their OWN account (409 `self_modification`; own name/employee-id edits stay allowed), and removing an ACTIVE
  admin (disable or demote) is refused when zero active admins would remain (409 `last_admin`, via
  `activeAdminCountExcluding`). Demoting a current admin also `revokeUser`s so the old admin cookie cannot outlive
  the demotion. `DELETE /users/:id` gains the same self + last-admin guards. Audit detail now lists changed fields.
- **No DB unique index** was added for `employee_id`: migrations carry none and existing data may already hold
  duplicates, so a unique index could fail to create on a live DB (same reasoning as earlier decisions) — the
  app-level check is the safe gate.
- **Renderer**: User Management gains an Edit button → modal (Name / Employee ID / Role) via the existing
  `updateUser`. Access Control gains an Edit button → modal (Type/Name/Allowed IP/MAC/Status) via `updateDevice`
  (this is the path to fix a flagged-invalid IP; server re-validates). Device Delete and Force-logout moved from
  `window.confirm` to the shared ConfirmModal (danger + type-to-confirm for delete), matching User Management.

**Rejected alternatives:** (a) leave Employee ID immutable — user explicitly wants it editable; risk accepted
(login-history rows keep the old text id). (b) DB partial unique index — see above. (c) Server-side "cannot edit
self" entirely (UI-only hiding) — server is the authority; the UI surfaces the 409 text.

**Touches:** `artifacts/api-server/src/routes/admin.ts` (user PATCH/DELETE guards + employee_id + user_type sync),
`artifacts/feeder-scanner/src/admin/api.ts` (updateUser patch +employeeId),
`artifacts/feeder-scanner/src/admin/pages/UserManagement.tsx` (Edit modal),
`artifacts/feeder-scanner/src/admin/pages/AccessControl.tsx` (Edit modal + ConfirmModal delete/force-logout),
`artifacts/api-server/src/__tests__/admin-users-devices.test.ts` (new, mocked-DB route tests).

**Verification:** IDE diagnostics clean on api-server + feeder-scanner. Typecheck + api-server suite pending
(Bash tool intermittently unavailable); new test file covers update success, duplicate employee id, invalid role,
404, self-demote/self-disable, last-admin demote/delete (block vs allow), device PATCH success + invalid-IP 400.
**Git:** not committed. Client deploy deferred (client offline) — ships in next batch.
## Data Management rework — DB backup safety + de-couple browser-local tools (2026-09-09)

**Context:** User asked to improve the data-management system; confirmed scope (AskUserQuestion) = DB backup
safety + separating browser-local tools first (in-UI restore-to-new-DB and master-data screens deferred). Admin
Data Management mixed server pg_dump runs with localStorage Restore/Analysis under misleading tabs, offered no way
to download a backup off the machine (critical on the single-disk client), surfaced no storage-health (BACKUP_DIR
unset / same-disk), and its Restore consumed a .json that nothing on the page could produce.

**Decision & why:** rebuild Data Management as one page with two clearly separated groups — **Server database**
(backups + health + guided manual restore) and **This browser (local only)** (round-trip export/restore/analysis/
purge). New server surface (admin-cookie + CSRF): `GET /api/admin/backups/storage` returns non-logging storage
health (new `getBackupStorageStatus()` + `estimateNextBackupAt()` in backup-service.ts) plus retention/schedule;
`GET /api/admin/backups/:id/file` streams a `success` run's .sql with containment (resolved path must stay under
BACKUP_DIR) + file-exists guard so an admin can copy backups to a NAS/USB. Renderer: `adminApi.getBackupStorage()`
and `downloadBackup(id)`; `backup.ts exportLocalSnapshot()` makes localStorage restore usable end-to-end (checksum
field intentionally omitted — restore hashes the whole file, so a self-referential checksum cannot match).
Restore stays manual psql (PRD §8), now guided in the UI with a copyable command.

**Rejected alternatives:** (a) Add a server restore endpoint now — deferred (higher risk) per user; PRD §8 keeps
restore manual. (b) Include a self-checksum in exportLocalSnapshot — would fail restoreBackup's whole-file hash;
omitted instead. (c) Keep tabs — they made browser-local tools look like server backup/restore.

**Touches:** `artifacts/api-server/src/services/backup-service.ts` (status + estimate exports),
`artifacts/api-server/src/routes/admin.ts` (two GET routes),
`artifacts/feeder-scanner/src/admin/api.ts` (getBackupStorage, downloadBackup, BackupStorage type),
`artifacts/feeder-scanner/src/admin/backup.ts` (exportLocalSnapshot),
`artifacts/feeder-scanner/src/admin/pages/DataManagement.tsx` (two-group rework),
`artifacts/api-server/src/__tests__/admin-users-devices.test.ts` (storage/file/estimate tests appended).

**Verification:** tsc clean (api-server + feeder-scanner); api-server suite (341 → 347 expected) and feeder-scanner
(43) green; new tests cover storage-unset, file 404s, and estimateNextBackupAt. Manual on dev admin portal per
plan (health banner when BACKUP_DIR unset, create→download round-trip, browser group export→restore).
**Git:** not committed. Client deploy deferred (client offline) — next batch.
## Reports captured server-side (all report types) — not per-PC folder picking (2026-09-11)

**Context:** The admin Report Output page's "This PC" card showed "This browser does not support the folder
picker (Chrome, Edge, Brave or Opera required)". User directive: do NOT configure a folder one PC at a time —
capture report data on the server and store it into a particular directory on the server PC. Root cause of the
message: the per-PC client folder uses the File System Access API, available only in Chromium AND a secure context
(https/localhost) — the shop-floor client is plain HTTP (192.168.10.114), where it can never work.

**Decision & why (confirmed via AskUserQuestion: app-folder directory, ALL report types):** make the SERVER the
capture point. The existing Module 15 archive (report_output_settings.archiveRoot, `<root>/YYYY/MM/<type>/`) already
captured the per-session report PDF; extend it to every server-generated report:
- New `archiveExistingFile(reportType, entityId, sourcePath, format)` in `report-archive-service.ts` — copies an
  already-written export (the file ExportService produces for BOM/FPY/OEE/etc.) into the same archive, records
  path+size+sha256 in `report_archive_record`, deduped per (reportType, entityId); never throws (archival must not
  break a download).
- `routes/reports.ts` export handler now calls it for every export, with `entityId` = the `reports` row id (one
  archived file per export, so repeated exports each keep their own copy).
- Directory configured to `<app>/report-archive` (dev: repo root; client: `/home/ucalelectronics98/smt-verification/report-archive`)
  via `archiveEnabled=true` + `archiveRoot` in `report_output_settings`; the dir is git-ignored (runtime data).
- The per-PC client-folder feature is left in place but is no longer the mechanism; no per-PC setup is required.

**Rejected alternatives:** (a) Keep the per-PC folder picker — impossible on the HTTP client and needs a Chromium
browser per PC. (b) Save As / normal Downloads only — leaves no server-side copy. (c) Per-report-type directories
keyed by business id (bomId etc.) — chose the export row id so every export is retained and dedupe is unambiguous.

**Touches:** `artifacts/api-server/src/services/report-archive-service.ts` (archiveExistingFile + copyFile import),
`artifacts/api-server/src/routes/reports.ts` (archive every export),
`artifacts/api-server/src/services/__tests__/report-archive-service.test.ts` (+3 tests), `.gitignore`
(`/report-archive/`), runtime: created `<app>/report-archive` + enabled the DB setting.

**Verification:** tsc clean; api-server suite **349 passed** (was 346) / 36 skipped. Live: BOM xlsx export archived
to `report-archive/2026/09/bom/6_…xlsx` (8,377 B) and session 65 PDF to `report-archive/2026/09/session/65_…pdf`
(~108 KB), matching the delivered bytes.
**Git:** not committed. Client: set the same archive root on deploy (client offline).
## Report Output — suggested archive root prefill + client deploy payload staged (2026-09-11)

**Context:** Follow-up to "reports captured server-side". On the client the archive root must be set via the Admin
Report Output page (Option A), but typing a host-specific absolute path is error-prone. Also the client is offline,
so the all-report-types archiving cannot be deployed yet.

**Decision & why:** have the server SUGGEST the default so Option A is one click:
- `GET /admin/report-output-settings` now also returns `suggestedArchiveRoot` = `<deploy root>/report-archive`,
  derived from the running bundle (`path.resolve(__dirname, "..")`), which resolves to the repo root on dev and the
  install root on the client — no hard-coded host path.
- The Report Output page prefills the archive-root field with it (when unset), shows it as the placeholder, and adds
  a **"Use suggested"** button. Hint text updated: files land in `<root>/year/month/<report type>/` for session
  reports AND every export (BOM/FPY/OEE/…).
- Client deploy payload staged (dist only, runtime files, source maps excluded) at `/tmp/smt-client-dist.tgz`
  (dist/index.mjs + dist/public/**) for the next reachable window; client serves `/report-archive` after the admin
  sets the root (or clicks Use suggested).

**Rejected alternatives:** (a) Hard-code the client path server-side — breaks dev/repo installs and any relocation.
(b) Auto-enable archiving with a default root on first boot — silently starts writing PDFs to a path an operator
never chose; kept explicit via the admin toggle.

**Touches:** `artifacts/api-server/src/routes/admin.ts` (suggestedArchiveRoot),
`artifacts/feeder-scanner/src/admin/api.ts` (response type),
`artifacts/feeder-scanner/src/admin/pages/ReportOutput.tsx` (prefill + "Use suggested" + hint).

**Verification:** tsc clean (both packages); api-server **349 passed** / 36 skipped; dev API rebuilt + restarted
(health 200). Client tarball built (2.4 MB, 22 files). Archive capture already verified live (bom + session files).
**Git:** not committed. Client deploy + archive-root setup pending (client offline).
## Deep endpoint testing: scratch-DB integration run + CI smoke job (2026-09-13)

**Context:** User asked to deep-test the whole app, every endpoint. A live sweep of all 213 routes (unauthenticated,
every method) + an authenticated GET pass found **no 5xx** and correct guards — but it deliberately skipped
authenticated *mutations*, and CI never ran the real-DB tests (no postgres service; integration files are gated on
DATABASE_URL_TEST, so they were skipped in every run).

**Decision & why:** close both gaps by reusing tooling that already exists rather than writing new frameworks:
- **Scratch-DB integration run**: create `smtverification_smoke`, `pnpm --filter @workspace/db run push-force`
  (drizzle schema), `pnpm --filter @workspace/api-server run seed:users` (the repo's own seeder, honours
  DATABASE_URL_TEST), then `run test:integration`. That exercises the authenticated write paths (create session,
  handover, QA complete, notifications, ownership) against a disposable DB. Scratch DB dropped afterwards.
- **`scripts/smoke-endpoints.mjs`** (new): discovers every route from `src/routes/*.ts`, hits each one paced
  (default 400 ms so the 200/min api limiter isn't tripped by ~210 requests), optional authenticated GET pass,
  and **fails only on 5xx**. Mutations are sent with an EMPTY body so handlers must reject with 4xx before writing —
  the sweep never mutates data, so it is safe against any server. Root script: `pnpm smoke`.
- **CI job `integration`** (`.github/workflows/ci.yml`): postgres:16 service → `typecheck:libs` → db push-force →
  seed → `test:integration` → build → boot API → `smoke-endpoints.mjs` (operator1) → dump API log on failure.

**Fix found by the scratch run:** `ownership-l3.test.ts` "legacy session ownership" fixture only set
`operator_name` and expected the owner to pass — stale since the strict `changeover_operators` join (decision
2026-08-10 "2b"). Fixture now inserts an accepted ownership row (and deletes it before the session in afterAll);
the test's title states the real rule. That was the only failure: **36 passed / 4 skipped**.

**Rejected:** (a) authenticated-mutation sweep against the dev DB — would write garbage to real data.
(b) Parsing the Express router stack for the route list — source regex is simpler and already proven (213 routes).
(c) Adding a new test framework/dependency — node fetch + the existing vitest harness cover it.

**Touches:** `scripts/smoke-endpoints.mjs` (new), `package.json` (root `smoke` script), `.github/workflows/ci.yml`
(integration job), `artifacts/api-server/src/__tests__/integration/ownership-l3.test.ts` (fixture fix).

**Verification:** local sweep `routes=213 requests=326 statuses {200:54,400:2,401:225,403:35,404:10} SMOKE_OK`;
scratch-DB integration `6 files passed, 36 passed / 4 skipped`; workspace typecheck clean; api suite **349
passed**. CI job YAML parses but has **not been executed** (no CI runner here) — first CI run will confirm it.
**Git:** not committed.

## CI security gate: audit RUNTIME deps only (2026-09-13)

**Context:** The first push after this session's work revealed the pipeline has been red since at least Sep 3: the
`Security Audit` job failed and every downstream job (Build, Unit, Type Check, the new Integration+Smoke) was
skipped. Cause: `pnpm audit --audit-level=high` reported 32 vulnerabilities (11 critical, 14 high) whose paths all
run through the Electron PACKAGING devDependency chain
(`artifacts/feeder-scanner > electron-builder > app-builder-lib > js-yaml | plist > @xmldom/xmldom`).
`pnpm audit --prod --audit-level=high` in the same tree reports **0 high/critical (3 moderate)** — i.e. nothing we
ship is implicated; the failures were build-time tooling the dist-only client deploy never executes.

**Decision & why (user chose):** scope BOTH workflows' gates to runtime deps
(`pnpm audit --prod --audit-level=high`) so the pipeline gates on what actually ships, and leave the build-tool
advisories to Dependabot (which still reports them). Rejected: patching the ~30 transitive advisories now (kept
available as the usual tiered dep-PR work), and dropping the Electron packaging path outright (product decision —
`dist`/`dist:linux` scripts remain for a future packaged build).

**Touches:** `.github/workflows/ci.yml`, `.github/workflows/ci-cd.yml`.

**Verification:** both workflow YAMLs parse; local `pnpm audit --prod --audit-level=high` exits clean of
high/critical. Next push should let Build → Unit → Integration+Smoke run for the first time.
**Git:** committed with the CI change.

## Release pipeline: frontend bundle budget 3 MB → 4 MB (2026-09-13)

**Context:** With the audit gate scoped to prod deps, the release pipeline (ci-cd.yml) advanced and failed at
"Stage 6 — Production Build → Check build sizes": the single client JS chunk is 3,492,536 bytes against a 3 MB cap.
Everything else in that pipeline (lint/typecheck, unit, integration, security audit) passes.

**Decision & why (user chose):** raise the budget to 4 MB. The admin portal is bundled into the same chunk as the
operator UI (no code-splitting), so the SPA sits ~3.5 MB; the app is served over the shop-floor LAN where size
affects first load only. Rejected for now: lazy-loading the admin routes to hold the 3 MB budget — that is the
real fix and is left as a follow-up task.

**Touches:** `.github/workflows/ci-cd.yml` (MAX_SIZE 3 MB → 4 MB + comment).

**Verification:** YAML parses; re-push should turn Stage 6 green so stages 7–8 can run.

## Dependency advisories — Tier 1: the shipped deps (2026-09-13)

**Context:** Dependabot showed 32 open alerts (11 critical / 14 high / 7 medium) on the default branch, all labelled
"runtime" — misleading: pnpm has a single workspace lockfile, so Dependabot cannot tell dev from prod. pnpm's own
`audit --prod` showed the truth: **3 moderate ship** (`qs` ×2 advisories, `fflate`); the other 29 come from build/test
tooling (`orval` codegen 12, `@xmldom/xmldom` 8, `fast-uri` 4, `js-yaml` 1, `vitest`/`@vitest/mocker` 2).

**Decision & why (user chose Tier 1 only):** fix what ships and stop there for now — root `pnpm.overrides`
`qs >= 6.16.0`, `fflate >= 0.8.3` (the existing `qs: ^6.15.2` entry was replaced). Overrides live in the ROOT
package.json per the established workflow, then `pnpm install` to land them in the lockfile.
Rejected for now: Tiers 2–3 (vitest bump; orval 8.22 + js-yaml/@xmldom/fast-uri overrides) — dev-only exposure,
deferred to keep this change reviewable.

**Touches:** `package.json` (root overrides), `pnpm-lock.yaml` (qs 6.16.0, fflate 0.8.3).

**Verification:** `pnpm audit --prod --audit-level=high` → **"No known vulnerabilities found"** (was 3 moderate).
Workspace typecheck clean; api suite 349 passed; feeder-scanner 43 passed; both bundles rebuild; dev API restarted
healthy. Dependabot will still list the 29 dev/build advisories until Tiers 2–3.

## Dependency advisories — Tier 2: test tooling (2026-09-13)

**Context:** After Tier 1 cleared the shipped advisories, the remaining board included 2 medium advisories in the
test runner (`vitest` + `@vitest/mocker` < 4.1.11), both dev-only.

**Decision & why (user chose Tier 2 as the next slice):** `pnpm update vitest @vitest/coverage-v8 -r` → vitest
4.1.11 (subpackages follow), which clears those two. No runtime impact; suites re-run because the runner itself
changed. Tier 3 (orval codegen + the Electron chain: js-yaml / @xmldom/xmldom / fast-uri) still pending.

**Touches:** `artifacts/api-server/package.json`, `artifacts/feeder-scanner/package.json`, `pnpm-lock.yaml`.

**Verification:** api suite 349 passed; feeder-scanner 43 passed on vitest 4.1.11. Full `pnpm audit` 32 → **27**
(remaining 11 critical + 14 high + 2 moderate are all build/codegen tooling: orval, @xmldom/xmldom, fast-uri,
js-yaml). Prod audit remains clean.

## AUTO_LEGACY — serial order, progress count, and multi-row validation

**Context:** The client reported AUTO_LEGACY "shows a feeder selected but nothing works serially". Traced on the
dev server, not inferred. AUTO_LEGACY never scans a feeder barcode: a client effect (`ActiveSession.tsx:493-502`)
auto-locks the next un-verified feeder, drawn from `verificationProgress.remainingFeeders[0]`, whose order comes
entirely from the order of the `bomDetail.items` array (`ActiveSession.tsx:511-542` preserves API order in a Map).
`GET /api/bom/:id` had **no ORDER BY** in any released version, so that array was raw DB row order. Reproduced
with the real `buildCandidates` module against real BOM 3 data: HEAD locks `YSMF020` (sr_no `"00"`, the true
first feeder) and advances; the v2.5.1 order locks `YSMF021` while the operator physically loads `YSMF020`, so no
MPN ever matches and the feeder never advances. The sr_no ORDER BY fix (`cceb3c9`, Sep 8) is in **no release
tag** — latest is v2.5.1 (Sep 3) — so every client install has this. Three further defects surfaced:
`GET /sessions/:id` computed `bomItemCount` with a non-distinct `count()` (live bug: BOM 12 has 11 rows / 10
distinct feeders, so the client's progress could never reach 100% and `isComplete` never went true);
`buildLegacyCandidates` offers every row's MPNs for a feeder while the server validated only `primaryItems[0]`
(client-accepted → server-rejected → stuck feeder); and the client split internal part numbers on `/[\s/]+/`
while the server split on `/\s+/`. All three AUTO_LEGACY sessions in the dev DB (13, 25, 45) sit in `active`
with zero scans.

**Decision & why (four explicit user choices):** (1) Fix tiers A+B+C together. (2) Enforce the serial order
**both** server- and client-side — the server's ORDER BY already existed in HEAD, but the client's serial engine
trusting network array order is the actual defect, so `compareBomOrder` now sorts explicitly before grouping.
(3) `sr_no` is nullable and several BOMs have it blank, where the numeric-sr_no ORDER BY changes nothing — so
blank/non-numeric rows fall back to a **numeric-aware feeder_number sort** (F2 before F10), not insertion order.
(4) Reconcile the multi-row asymmetry **server-side** by validating against every row of the feeder when no
`selectedItemId` is named (one change in the shared path, and it matches what the client already offers); an
explicit selection keeps the strict single-row check, so AUTO's alternate-picker semantics are untouched. The
matched row is now also used for the recorded `partNumber`/`description`/`location`, so an accepted alternate is
not attributed to the primary row. `hasExpectedMpn` intentionally still reflects the recorded row, leaving
"does this feeder require an MPN at all" unchanged.

**Touches:** `artifacts/api-server/src/routes/bom.ts` (ORDER BY gains the feeder_number fallback),
`artifacts/api-server/src/routes/sessions.ts` (`bomItemCount` → `count(distinct feeder_number)`, matching
`verificationService.ts:305` and the pending_qa auto-transition; the scan handler's `feederRows` union;
`tokenizeInternalPartNumber` split regex), `artifacts/feeder-scanner/src/utils/bomOrder.ts` (new, mirrors the
server ORDER BY), `artifacts/feeder-scanner/src/feeder/pages/ActiveSession.tsx` (sorts before grouping).

**Verification:** api-server `tsc --noEmit` and feeder-scanner `tsc --noEmit` both clean. api-server default
suite **349 passed / 42 skipped**; feeder-scanner **49 passed** (6 new `bomOrder` cases). New integration file
`src/__tests__/integration/autolegacy-ordering.test.ts` (6 tests) passes against a real Postgres, and was
confirmed to **fail 4/6 on the stashed pre-fix code** (`['F10','F2','F8']` ≠ `['F2','F8','F10']`, `3` ≠ `2`,
`'reject'` ≠ `'ok'` twice) — so it guards the actual regressions. Not deployed: reaching a client needs a new
tag through `scripts/package-release.sh` + the client update script, which is why the original fix never landed.

**Note for future integration tests:** the existing `feederFlow.test.ts` template hand-signs a JWT with a
22-char `JWT_SECRET` fallback, but `getJwtSecret()` (`authTokens.ts:25`) throws below 32 chars, so that template
401s unless a ≥32-char secret is supplied. CI sets one (`ci-integration-jwt-secret-0123456789`); locally the
secret must be set explicitly to run integration tests.

## AUTO_LEGACY — correction: the actual root cause was a first-paint race, not ordering

**Supersedes the diagnosis in the entry above.** Driving the real UI settled it. The operator's screen
genuinely read `AUTO LEGACY — FEEDER F01 AUTO-LOADED · SCAN MPN / INTERNAL ID` / `Feeder F01 selected`, and the
browser console showed why, in order:

```
[DEBUG] BOM ID: 14
[DEBUG] BOM loading: true
[DEBUG] BOM detail: undefined        <- the auto-lock effect fires here
[BOM FEEDERS] ["FR-22","FR-23","FR-24","FR-25","FR-27","FR-30","FR-32","FR-35"]
```

`verificationProgress.remainingFeeders` is backed by `useVerificationStore.bomEntries`, which **starts as the
bundled sample BOM** (`useVerificationStore.ts:191`, `BOM_DATA = [F01, F02]`) and is only replaced once
`bomDetail` arrives — and the auto-lock effect is declared *before* the effect that replaces it, so on the first
commit where the real BOM lands the effect still sees the sample entries. It locked `F01`, a feeder BOM 14 does
not contain. From then on it was unrecoverable: setting `pendingFeeder` makes the effect's own guard
(`if (scanStep !== "feeder" || pendingFeeder) return`) bail out forever, so it never re-locked, and
`handleScanBarcode` could never resolve `lockedFeeder` for a feeder absent from the BOM. That is the whole
failure: "shows a feeder selected but nothing works serially", with zero scans in `scan_records` for all three
of the day's test sessions (80, 81, 82). The ordering gap and the count/validation bugs above are real and
still worth having fixed, but they were **not** what stopped the dev server — BOM 14 has `sr_no` filled in, so
ordering was already correct there.

**Decision & why:** two guards, both at the shared point. (1) `pickNextLegacyFeeder(remainingFeeders, bomItems)`
in `bomOrder.ts` returns the first un-verified feeder that **exists in the loaded BOM**, so the sample fallback
can never be locked; extracted as a pure function rather than left inline so the subtlety is unit-tested.
(2) the `!lockedFeeder` recovery path now also clears `pendingFeeder`, so a session already stranded on a
phantom feeder self-heals on the next scan instead of needing a page reload. Verified live: the label now reads
`FEEDER FR-22 AUTO-LOADED`, and a full browser walkthrough advanced FR-22 → FR-23 → FR-24 → FR-25 (lot skipped
with Enter), each scan persisting as `ok` in `scan_records`, then resumed at FR-25 → FR-27 after a reload.

**Also note — the dev server was running a stale build.** `smtverify-api` runs `dist/index.mjs` and restarting
it does *not* rebuild, so the previously compiled bundle (built 2026-09-13 16:02) was serving without any of the
server-side changes. `pnpm --filter @workspace/api-server run build` + `systemctl restart smtverify-api` is
required for source changes to take effect on the dev server. Verified after the rebuild on live data:
`GET /api/bom/12` → `F8,F16,F17,F18,F18,F19,F32,F61,F71,F74,F97` (natural fallback order) and
`GET /api/sessions/76` → `bomItemCount = 10` (was 11).

**Touches:** `artifacts/feeder-scanner/src/utils/bomOrder.ts` (`pickNextLegacyFeeder`),
`artifacts/feeder-scanner/src/feeder/pages/ActiveSession.tsx` (effect uses it; `!lockedFeeder` clears
`pendingFeeder`), tests in `src/utils/__tests__/bomOrder.test.ts`.

**Verification:** feeder-scanner `tsc --noEmit` clean, **54 passed** (5 new `pickNextLegacyFeeder` cases).
Browser walkthrough on session 82 (BOM 14) via Playwright against the running dev server.

## QA name in the report showed the supervisor — confirmations were stamping the actor

**Context:** Reported as "in the report, instead of the QA name the supervisor name is there — and everywhere".
The report's QA field was reading `sessions.qa_name`, so the fault was the value being written there. Traced to
the three QA-confirmation writes in `routes/verification.ts`, all of which did `.set({ ..., qaName: actor.name })`
— the ACTING user's name — while the routes they belong to are gated `requireRole("qa", "supervisor", "admin")`.
So whenever a supervisor performed the confirmation, `qa_name` was overwritten with the supervisor's name, and
every QA-labelled surface then printed it: the PDF approvals block (`drawApprovals`, role "QA ENGINEER"), the
info grid, the XLSX "QA" row, and the on-screen report (`session-report.tsx`). Dev data proves it — session 83
has `supervisor_name` "Maroti Biradar" but `qa_name` "Supervisor 1", confirmed by a `qa_manual_confirm` audit
entry whose `verifiedBy` is the supervisor's user id.

**Decision & why:** one helper, `qaNamePatch(actor)` in `verification.ts`, returns `{ qaName: actor.name }` only
when the actor's role is `"qa"`, and `{}` otherwise — spread into all three `.set({...})` calls. So a QA login
still stamps the QA who verified (unchanged behaviour), while a supervisor's or admin's confirmation leaves the
QA chosen at creation intact. Deliberately **not** stamping for supervisors: `qa_name` means "the QA engineer on
this changeover", the assigned QA is the correct value for a report field labelled QA Engineer, and the
confirmer is already recorded in the audit entry's `verifiedBy`. No schema change; the status transition itself
is untouched.

**Touches:** `artifacts/api-server/src/routes/verification.ts` (`qaNamePatch` + 3 call sites: manual-confirm,
complete, and the review-complete branch).

**Verification:** new integration file `src/__tests__/integration/qa-name-attribution.test.ts` (3 tests, real
Postgres): a supervisor's confirmation keeps the assigned QA name, a QA's confirmation still stamps their own
name, and the session still reaches `qa_confirmed` either way. **Confirmed to fail on the pre-fix code** —
`expected 'it-supervisor' to be 'Assigned QA Person'` — and pass after. api-server `tsc --noEmit` clean; suite
**349 passed / 45 skipped**. Live on the dev server after rebuild + restart.

**Data note:** session 83's `qa_name` is already clobbered and the original is NOT recoverable — the
`changeover_created` audit entry stores only `{id, lineName, bomId, bomName, verificationMode}`, no QA name.

## Handover was only reachable from the loading tab — now in splicing too

**Context:** "the handover is available only in the loading, add this into the splicing also". The `⇄ H/O`
button and `HandoverModal` existed only in `ActiveSession.tsx`'s loading view (guarded by `status === "active"`),
so once a changeover moved into splicing the operator could no longer hand it over — even though a splicing
phase can run long enough to cross a shift boundary, which is exactly what handover is for.

**Decision & why:** added to the shared place — `SplicingPage` (`feeder/pages/Splicing.tsx`) — because that one
component renders BOTH as the Splicing tab inside `ActiveSession` and as the standalone `/feeder/splicing`
route, so a single change covers both surfaces. The button sits in the page's title bar next to "Back To
Verification" and reuses the existing `HandoverModal` unchanged (`{open, onOpenChange, sessionId, onSuccess}`).
Gated on `["qa_confirmed", "active_splicing"].includes(activeSession?.status)` — derived from `activeSession`,
which is what every other piece of state on this page already comes from. The guard exists because
`/feeder/splicing` renders this page for a session in any status, and handover is meaningless before QA has
released the changeover for splicing or once splicing has been submitted to QA.

**Touches:** `artifacts/feeder-scanner/src/feeder/pages/Splicing.tsx` (import, `showHandoverModal` state,
`canHandover` guard, header button, modal render).

**Verification:** feeder-scanner `tsc --noEmit` clean, suite **54 passed**. Driven in a real browser: the `H/O`
button is present and clicking it opens the Shift Handover dialog ("Incoming Operator", "Initiate Handover")
both at `/feeder/sessions/83?tab=splicing` and at `/feeder/splicing`.

**Reminder for both fixes:** the dev API serves a PREBUILT `dist/` and `systemctl restart` does not rebuild.
`systemctl restart` also timed out once and left the OLD process running — always confirm the listening pid's
start time is later than the dist mtime (`ss -ltnp | grep :3000`, `ps -o lstart -p <pid>`).

## Handover now releases the outgoing operator (single-active guard made handover-aware)

**Context:** Tracing the handover workflow (see flow.md §9) turned up that the single-active-changeover guard was
handover-blind. `findBlockingSession` resolves ownership through `ownedSessionIds` = `changeover_operators` rows
with `status='accepted'`. Accepting a handover adds such a row for the incoming operator (correct — they now own
it) but the outgoing operator's row survives, so the person who handed the changeover over stayed blocked from
starting their next one until that session reached `splicing_pending_qa` or closed — defeating the shift-change
case handover exists for.

**Decision & why (confirmed via AskUserQuestion):** release the outgoing operator but keep their read access. A
`NOT EXISTS` clause on `ownedSessionIds` excludes any session where another row carries
`from_operator_id = <actor> AND status = 'accepted'` — i.e. a handover this actor initiated that the recipient
actually accepted. Chosen over flipping the outgoing row's status (the simpler option) because that row is also
what grants read access, so the operator would lose the ability to open a session they had just been working.
Keyed on the recipient's row reaching `accepted`, so a **pending** or rejected handover still blocks the sender —
two logins can never both treat one changeover as theirs.

**Touches:** `artifacts/api-server/src/routes/session-guards.ts` (`ownedSessionIds`).

**Verification:** two tests added to `handover-accept.test.ts` — accepting releases the sender (and blocks the
recipient), and a still-pending handover does not release them. The first **fails on the pre-fix code**
(`expected 76 not to be 76`: the guard returned the handed-over session itself). Its `afterAll` now cleans every
session `seedSession()` creates, since the added test leaked a third fixture and broke the BOM delete on its FK.
api-server suite **349 passed**; **integration suite 8 files / 47 passed / 4 skipped**. Also worth recording:
with a correctly-sized (≥32 char) `JWT_SECRET`, the whole integration suite passes locally — `feederFlow.test.ts`
only failed before because of its 22-char fallback secret.

## Handover picker — supervisor list never populated; pickers made searchable

**Context:** Reported as "in the shift handover section there is not supervisor option". Two independent faults,
both required for the symptom: `GET /verification/handover/operators` returned `{ operators }` only — it queried
`role = 'operator'` and never looked at supervisors — and the modal's `supervisors` state was declared but
**never assigned**, so even a correct payload would have left the dropdown empty. The client only ever called
`setOperators`.

**Decision & why:** the endpoint now returns both lists (`{ operators, supervisors }`) in one round trip, and the
client sets both. The endpoint additionally filters to `is_active = true`: a handover target has to be able to
log in, and a deactivated account would leave the changeover owned by nobody — dev has a dozen disabled
`Load Operator NN` fixtures that were being offered as targets. The pickers were then rebuilt as a shared local
`PersonPicker` (Popover + search Input + a `max-h-56 overflow-y-auto` list) replacing the plain Radix `Select`,
per the request to search the roster by name and scroll it. Search matches name **or** employee id, since both
are shown in each row. No new dependency: `popover.tsx`, `input.tsx` and `cn` already existed, and `cmdk` is not
installed — adding it for two dropdowns would not have paid for itself.

**Touches:** `artifacts/api-server/src/routes/verification.ts` (handover/operators), `artifacts/feeder-scanner/src/feeder/HandoverModal.tsx` (imports, `PersonPicker`, both call sites; the now-unused `Select` imports were dropped).

**Verification:** new test in `handover-accept.test.ts` — the picker lists supervisors, includes an active
operator, and excludes a deactivated one. **Fails on the pre-fix code** with
`TypeError: Cannot read properties of undefined (reading 'map')` (`res.body.supervisors` did not exist).
api-server **349 passed**; feeder-scanner **54 passed**; both typechecks clean. Endpoint confirmed live against
the dev API: 10 active operators, 2 supervisors (previously zero supervisors). **The search/scroll interaction
was NOT browser-verified** — the Playwright venv was deliberately removed mid-task, so that part rests on
typecheck and code review only.

## Handover makes the changeover read-only for the giver (from the moment they initiate)

**Context:** Requested as "after handover they can't do the further process" — with the clarification that the
**giver** keeps read access but must not keep working. Until now nothing stopped them: initiating a handover only
inserted a `pending` row, the session kept its status, and every write route still accepted them. Two people
recording work against one changeover is precisely the failure handover exists to prevent, and a client-side
disable is defeated by a second tab.

**Decision & why (confirmed via AskUserQuestion):** the block starts **immediately on initiating**, not on
acceptance — so `pending` and `accepted` both make the giver read-only. `session-guards.ts` gains
`outgoingHandover(sessionId, actorId)` returning the recipient name + status (keys on
`from_operator_id = actor AND operator_id <> actor`), with `hasOutgoingHandover` as its boolean form. A new
`blockIfHandedOver` middleware sits after `requireLegacySessionOwnership` on the nine routes that **record work** —
scans (POST/DELETE), splices, splice-failure, splice-clear, submit-qa, submit-splicing-qa, mode, and closure — and
answers `409 { error: "handover_read_only" }`. The **GET** routes are deliberately untouched: read access is the
whole point, and the middleware is keyed on the actor having *given* the changeover away, so a supervisor
overriding a splice lock on someone else's session is unaffected. `GET /sessions/:id` now also returns
`handoverGivenAway: { toOperatorId, toName, status } | null` for the caller, so the UI explains the state instead
of letting the operator scan into a 409.

**Touches:** `artifacts/api-server/src/routes/session-guards.ts` (`outgoingHandover`, `hasOutgoingHandover`),
`artifacts/api-server/src/routes/sessions.ts` (`blockIfHandedOver` + 9 route applications, `handoverGivenAway` on
the detail response, supervisor notification on initiate),
`artifacts/api-server/src/routes/verification.ts` (giver notified on accept),
`artifacts/api-server/src/services/admin-background-jobs.ts` (recipient reminder job),
`artifacts/feeder-scanner/src/feeder/pages/ActiveSession.tsx` and `Splicing.tsx` (read-only banner, disabled
scan input, and a guard at the single scan entry each).

**Notifications** (all requested): recipient on initiate (already existed); **giver on accept** (they previously
had no signal that the changeover had actually changed hands); **supervisors on initiate** via `targetRole`;
and a **reminder job** every 10 minutes to the recipient while the handover is still pending — bounded to 4 hours
after `addedAt`, because by then the shift that handed over is gone and the pings are noise. Registered on the
existing `setInterval` pattern in `startAdminBackgroundJobs` (respects `ADMIN_BACKGROUND_JOBS=false`).

**Verification:** two new tests in `handover-accept.test.ts` — a pending handover makes the giver read-only
(asserted on the error **code**, so an unrelated 409 from the route's own status checks cannot pass it by
accident), the block survives acceptance, it does not leak to a session with no handover, and the recipient still
writes freely. Both **fail on the pre-fix code** with `expected 200 to be 409` — `submit-qa` returned 200, i.e.
the giver could still advance a changeover they had given away. api-server **349 passed** and integration
**49 passed / 8 files**; feeder-scanner **54 passed**; both typechecks clean; live on the dev server
(`handoverGivenAway` confirmed served, null for a caller who did not hand over).

**NOT browser-verified:** the read-only banner and disabled inputs in `ActiveSession`/`SplicingPage` rest on
typecheck and code review only — the Playwright venv had been removed and re-creating it was declined, so unlike
the earlier AUTO_LEGACY work there is no UI-level confirmation here.

## Handover reminder never fired — JS Date vs DB wall-clock, and hook-timeout fallout

**Context:** Re-tracing the handover flow from scratch against the live dev data found a pending handover
already sitting in the database (session 85, Suraj Gurav → Operator 1, pending since 11:52). Everything upstream
checked out — pending row, `handover_added` audit, recipient notification, recipient correctly 403 until
accepting, and the giver matching the read-only predicate. But the **reminder job had never fired**: the API
logged "Admin background jobs started", the tick ran, and it matched zero rows.

**Root cause (measured, not inferred):** `added_at` comes from the column's `defaultNow()` — Postgres **local**
wall-clock (`TimeZone = Asia/Kolkata` here) — while a JS `Date` parameter is sent as **UTC**. The job built its
bounds with `new Date(Date.now() - …)`, so the two sides differed by the offset (5h30m) and the "older than 10
minutes" comparison excluded every row. Proven by binding the same predicate both ways in SQL: the local-naive
bound matched **1** row, the UTC-naive bound matched **0** — and the job found 0. This is the same IST-naive
family as the recorded audit-chain skew, reached through a different door.

**Decision & why:** express the window in the **database's** clock domain — `added_at < now() - make_interval(mins
=> …)` — rather than constructing `Date` objects in JS. Both bounds move into one domain, so no offset can creep
back in. The startup path now also runs the reminder once (`void remindPendingHandovers()`), matching
`captureDbSize()`'s existing precedent, so a handover left pending across a restart is chased immediately instead
of after a full interval. The status filter was also wrong: it matched only `status = 'active'`, but the initiate
route allows a handover in any non-terminal status, so one started during `active_splicing` — the longest phase —
was never reminded at all. Now `notInArray(status, TERMINAL_STATUSES)`.

**Touches:** `artifacts/api-server/src/services/admin-background-jobs.ts`,
`artifacts/api-server/src/__tests__/integration/handover-reminder.test.ts` (new, 4 tests),
`artifacts/api-server/vitest.config.ts`.

**Verification:** the live proof — after the fix, session 85's recipient received "Changeover #85 is waiting for
you to accept the handover" (notification 85, 13:44:10); the same job ticked at 13:20 and produced nothing. The
new tests cover the mid-splicing case (fails under the old `status = 'active'` filter with `expected +0 to be 1`),
the "just initiated" case, a closed changeover, and a no-longer-pending handover. **Test fixtures must age rows
with `sql\`now() - make_interval(...)\``, not a JS Date** — writing one and comparing against `now()` in the job
is the very skew being fixed, so a JS-Date fixture would have made the test pass for the wrong reason.

**Test-infra note:** adding a ninth integration file pushed the parallel `beforeAll` hooks past vitest's 10s
default — each does a heavy `await import("../../app")`, and the timeout killed them mid-setup, leaving
half-created fixtures and reporting the file as failed with every test *skipped*, which reads as a product
failure. `hookTimeout: 60_000` / `testTimeout: 30_000` in `vitest.config.ts`. Suite now 9 files / 53 passed,
verified stable across two consecutive runs.

## Handover — reject now notifies; handing back no longer downgrades an owner

**Context:** Re-tracing the handover flow end to end (from the live pending handover on session 85) turned up two
live defects alongside the reminder bug.

1. **Reject notified nobody.** Accepting pushed a notification to the giver; rejecting did not. The giver is
   read-only from the moment they initiate (`blockIfHandedOver`), so a rejection silently *restored* their write
   access with no signal — they were left assuming they still could not act on the changeover.
2. **Handing back downgraded an existing owner.** The initiate path ran `onConflictDoUpdate` on
   `(sessionId, operatorId)` unconditionally setting `role: "handover", status: "pending"`. Handing a changeover
   to someone who already owned it — typically back to the creator — therefore rewrote their
   `creator`/`accepted` row, which (a) stripped their read access until they accepted, because
   `requireLegacySessionOwnership` only honours `accepted`, and (b) destroyed the `creator` role permanently.

**Decision & why (the hand-back choice confirmed via AskUserQuestion — "don't downgrade an existing owner row"):**
the reject handler now pushes the mirror of the accept notification. The initiate handler looks the recipient's row
up first: when it is `accepted` it updates **only** `fromOperatorId` + `notes`, leaving `role` and `status` alone —
they could already work the changeover, so there is nothing to accept, while `from_operator_id` is exactly what
makes the giver read-only (`outgoingHandover`) and releases them from the single-active guard
(`ownedSessionIds`). With no row, or a `pending`/`rejected` one, the existing insert + `onConflictDoUpdate`
re-arm path is unchanged. **Residual risk accepted knowingly:** in the hand-back case the giver becomes read-only
immediately and the recipient needs no acceptance, so if they have already left the station the changeover rests
with them — inherent to handover (you can always hand to someone absent), and a supervisor can re-initiate.

**Touches:** `artifacts/api-server/src/routes/verification.ts` (reject notification),
`artifacts/api-server/src/routes/sessions.ts` (initiate branch), `artifacts/api-server/src/__tests__/integration/handover-accept.test.ts` (3 tests).

**Verification:** all three new tests **fail on the pre-fix code** — `expected 'handover' to be 'creator'` (the
downgrade) and `expected 0 to be greater than 0` (no rejection notification) — and pass after; the re-arm test
passes both before and after, confirming that branch is untouched. api-server **349 passed**; integration
**9 files / 56 passed**; feeder-scanner **54 passed**; both typechecks clean; live on the dev server.

**Deliberately NOT done — the dead legacy initiate route.** The plan called for deleting
`POST /api/verification/handover/:sessionId`, but reading it to delete it revealed a documented, deliberate
retention decision in the code: *"Left in place rather than deleted so any out-of-tree client still gets a 404
instead of a crash; do not build on it."* That contradicts the plan's premise, so it was surfaced rather than
deleted. Worth noting the stated rationale does not hold — deleting the route also yields a 404 from Express's
default handler — so keeping it costs ~110 lines and one dead-table import for no compatibility benefit.
Awaiting a decision.

**Resolution (same day, user's call: delete it).** The legacy `POST /api/verification/handover/:sessionId` route
was removed — 115 lines — along with the `sessionHandoversTable` import it was the only user of
(`changeoverSessionsTable` stays; it has ~150 other references). The in-code rationale did not survive scrutiny:
deleting it returns `{"error":"Not Found"}` from Express's default handler versus the old misleading
`{"error":"Session not found"}`, i.e. the **same status code**, so any out-of-tree client is unaffected while the
trap is gone. Verified live after rebuild: legacy path 404s as an unknown route, the live
`POST /api/sessions/:id/handover` still 403s a non-owner as it should, and `/verification/handover/pending`
still 200s. api-server **349 passed**; integration **9 files / 56 passed**.
**Git:** `de90f9f` + the deletion commit.

## Line→Machine→Program, deviations, 200% QA — Slice 1: schema + migration

**Context:** Three features were requested: line-scoped machine **programs** so a program from another line cannot
be picked during BOM feeding/changeover, a **deviation** workflow for a non-BOM component under QA approval, and
an admin **toggle for 200% QA verification**. Reconnaissance changed two of the assumptions:

- **The `programs` family is dead schema.** `programs`, `program_versions`, `program_issues`, `issue_comments`
  are declared and exported but **no route imports `programsTable`, no `/programs` endpoint exists, and the client
  has no program UI** (its only "program" match is *Zebra Programming Language* in `lib/labels/zpl.ts`). Table
  counts confirmed: programs 0, program_versions 0, program_issues 0. Requirement 1 is a **build**, not an
  extension.
- **There is no Line→Machine relationship anywhere.** Lines are `approvers` rows with `category='line'` (name
  only — the schema comment omits 'line' but `routes/approvers.ts:28` filters it), machines are `master_lists`
  rows with `category='machine'` (flat, shared with defect_type), and `sessions.line_name`/`machine_name` are
  unvalidated free text. `programs.machine_id` was free text with no FK.

**Decisions (confirmed with the user):** 200% OFF **auto-approves** rather than skipping; a **machine belongs to a
line** and a program follows its machine; a deviation is raised **per feeder scan**, the operator proceeds but
**closure is blocked** until approved; program management is a new subsystem; the 200% setting is **snapshotted
per session** at submission; the migration touches **new records only**, existing rows stay unassigned.

**⚠️ `drizzle-kit push` is unsafe against an existing database — this is the most important finding.**
push makes the database match the schema, i.e. it **drops whatever the schema does not declare**. The live
database carries **twelve such tables**, four of them audit-chain backups:
`_prisma_migrations`, `audit_log`, `bom_alternatives`, `bom_headers`, `bom_line_items`, `changeovers`,
`splice_records_prisma`, `verification_scans`, and `audit_logs_rebase_bak_20260822084612 / …085900 / …090638 /
…092830`. `push --force` would have deleted them. It also aborts on its own for this release
(`programs.machine_id` text → integer needs an explicit `USING` clause, which the generator does not emit —
"column machine_id cannot be cast automatically to type integer"). A first push attempt without `--force`
stopped at an interactive prompt **instead of applying**, which is the only reason nothing was lost. push remains
correct on a FRESH database (that is what CI does, and it is how the test DB was migrated). **The upgrade path
for every existing database is `migrations/ops/0007_…sql`**, applied by `install-local.sh` and by the client
update script — purely additive, never a drop.

**Decision & why:** `migrations/ops/0007_line_machine_program_deviations_and_verification_settings.sql` creates
`line_machines` (`UNIQUE(machine_id)` — a machine is on one line; drop that index if one ever needs two),
`component_deviations` (per-scan, keeps rejected rows as history), `verification_settings` (single-row config,
seeded `splicing_qa_required = TRUE` so today's behaviour is the default and turning the gate OFF is a deliberate
admin act), the five new `sessions` columns, and the `programs.machine_id` retype + FK. The retype is guarded on
the current column type inside a `DO` block because the cast is **not** idempotent — re-applying it against an
already-integer column errors on `NULLIF(machine_id, '')`. Existing sessions get `splicing_qa_required = NULL`,
which is **read as TRUE**, so every historical changeover keeps the gate it actually ran under. The client update
script gains a migration step (it previously promised "code-only — NO database migration") that runs after the
source overlay and before the service restarts, failing loudly rather than starting an API against an
un-migrated database; `install-local.sh` gains 0007 for the seed row.

**Touches:** `lib/db/src/schema/{line_machines,component_deviations,verification_settings}.ts` (new),
`programs.ts` (`machine_id` → integer FK), `sessions.ts` (5 columns + 3 imports), `schema/index.ts`,
`migrations/ops/0007_…sql` (new), `scripts/install-local.sh`, `update-client-v2.5.3.sh`.

**Verification:** `typecheck:libs`, api-server and feeder-scanner `tsc --noEmit` all clean; lib/db schema test
passes. Dev and test databases verified **identical** for every new object (3 tables, 5 session columns,
`programs.machine_id` integer, settings row with `required=true`). The migration was applied twice to dev to
prove idempotency — second run produced only NOTICEs. Both deploy scripts pass `bash -n`. **No regression:**
api-server **349 passed**, integration **9 files / 56 passed**, feeder-scanner **54 passed**. No behaviour change
in this slice — nothing reads the new tables yet.

## Line → Machine — Slice 2: the relationship, its API, and enforcement

**Context:** Slice 1 added `line_machines` but nothing used it. This slice makes the line the primary filter:
pick a line, and only that line's machines are offered — and the API, not just the dropdown, enforces it.

**API (`routes/lines.ts`, registered in `routes/index.ts`).** `GET /api/lines` returns every line with its
machines plus the unassigned ones; read is open to any authenticated role because the operator's New Changeover
screen needs the mapping to filter its own dropdowns. `PUT /api/lines/:lineId/machines` replaces a line's set and
is role-gated to qa | supervisor | admin, mirroring `/api/masters`. Assigning a machine that already sits on
another line **moves** it — the operation deletes the old row inside the same transaction before inserting, which
is what keeps `UNIQUE(machine_id)` (a machine is on one line) from turning a legitimate drag-and-drop into an
error. Changes audit through the same chained helper the other configuration writes use
(`SECURITY_SETTINGS_UPDATED` / `REPORT_OUTPUT_SETTINGS_UPDATED`), with before → after in the detail so a
mis-assignment can be traced; `LINE_MACHINES_UPDATED` joins the closed `AuditEvent` union.

**Enforcement on `POST /sessions`.** The line and machine pickers were previously advisory — the API accepted any
string, so nothing stopped a machine running against a line it does not belong to. Both names are now resolved
against their rosters, and when **both** resolve and the machine is mapped to a different line the changeover is
**refused (409)** and `line_id`/`machine_id` are recorded on the session. Free text resolves to nothing and is
accepted exactly as before, which covers the picker's "Other" and every pre-existing session — that is what keeps
the enforcement additive rather than breaking (D6). A machine with no line mapping is allowed too: unassigned is
not misassigned.

**Client.** `NewSession.tsx` fetches `/api/lines` and narrows the Machine dropdown to the selected line's
machines; a line with no machines yet falls back to the full list rather than showing an empty picker — the same
rule the API applies, so an un-migrated line stays usable. `ManageApprovers.tsx` gains a full-width
**Line → Machine** section: each line shows its machines as removable chips plus a picker that adds one (moving it
off whatever line it was on).

**Touches:** `artifacts/api-server/src/routes/lines.ts` (new), `routes/index.ts`, `routes/sessions.ts` (chain
resolution + 409), `lib/auditLogger.ts` (event), `artifacts/feeder-scanner/src/feeder/pages/{NewSession,ManageApprovers}.tsx`,
`src/__tests__/integration/line-machine.test.ts` (new, 5 tests).

**Verification:** new integration file — assigning then moving a machine never duplicates (asserted by querying
`line_machines` directly), a cross-line machine is refused, the matching pair is accepted and **both ids are
recorded**, free text is still accepted, and an operator cannot reconfigure a line (403). **Fails on the pre-fix
code**: `expected 201 to be 409` — the mis-assignment was accepted outright. Full suites green: api-server **349
passed**, integration **10 files / 61 passed**, feeder-scanner **54 passed**; both typechecks clean. Verified live
end to end: `PUT` assigned dev's only machine to its only line, the re-read shows it on the line and gone from
unassigned, and the audit row reads `line=Line - 01 machines=[] -> [18]`.

## Machine programs — Slice 3: reviving the dead table and closing the chain

**Context:** `programs`, `program_versions` and `program_issues` had sat in the schema unused since the initial
commit — no route imported `programsTable`, no endpoint served it, no screen listed it, 0 rows. Slice 1 gave it a
real machine FK; this slice makes it a feature.

**API (`routes/programs.ts`).** `GET /api/programs` filters by `machineId`, or by `lineId` which resolves to that
line's machines. A line with **no** machines returns an empty list rather than everything — that fallthrough would
have been the exact cross-line leak the feature exists to prevent, and it is asserted by a test. `POST` / `PATCH`
/ `DELETE` are role-gated to qa | supervisor | admin like `/api/masters`; delete is **soft** (`deleted_at`),
because sessions reference a program and the reports that name it must keep resolving. All three write
`PROGRAM_CREATED` / `PROGRAM_UPDATED` / `PROGRAM_DELETED` through the chained audit helper.

**Session create** accepts an optional `programId` and refuses one that is not the chosen machine's programs (409)
— the picker is already filtered, but the API is what makes a program from another machine/line *impossible*
rather than merely inconvenient. `programId` is recorded on the session, so line → machine → program is
traceable end to end.

**Client.** `NewSession.tsx` resolves the picked machine to its id and offers only that machine's programs
(optional — a free-typed machine has no id to look programs up by, and existing changeovers ran without one).
`ManageApprovers.tsx` gains a **Machine Programs** section: list, add (name + machine + version), soft-delete.

**Two assumptions to confirm:** `programs.stage` is `NOT NULL` with no default and nothing ever populated it, so
it defaults to `"production"` rather than demanding a value the UI has no domain for. And `programId` is not in
the orval-generated `CreateSessionRequest` — the spec is `lib/api-spec/openapi.yaml` and regenerating is the
pending codegen tier, so the client casts at the call site (the same pattern used elsewhere for fields the
generated client has not caught up with). Both are noted in-code.

**Touches:** `artifacts/api-server/src/routes/programs.ts` (new), `routes/index.ts`, `routes/sessions.ts`
(program resolution + 409 + recording), `lib/auditLogger.ts` (3 events),
`artifacts/feeder-scanner/src/feeder/pages/{NewSession,ManageApprovers}.tsx`,
`src/__tests__/integration/programs.test.ts` (new, 5 tests).

**Verification:** new integration file — filtering by machine and by line, the empty-line case, a cross-machine
program refused, the matching one accepted **and recorded**, and an operator barred from creating programs (403).
**Fails on the pre-fix code**: `expected 201 to be 409` (the foreign program was accepted) and
`expected null to be '<uuid>'` (nothing recorded). Full suites green: api-server **349**, integration
**11 files / 66 passed**, feeder-scanner **54**; both typechecks clean. Verified live: created a program against
dev's machine (201), read it back filtered by that machine, soft-deleted it (the listing returns 0), and the audit
sequence reads `PROGRAM_CREATED … machine=18` → `PROGRAM_DELETED`.

## Deviation components — Slice 4 (server): raise, approve, and the closure gate

**Context:** The BOM specifies one part and a different one is used under an approved deviation. Slice 1 created
`component_deviations`; this slice implements the workflow behind it. Deliberately separate from the existing
BOM-verification **bypass** (an approval to skip BOM checking for a whole changeover) and from **qa_rejections**
(a QA refusing a scan) — both untouched.

**API (`routes/deviations.ts`).** `POST /sessions/:id/deviations` raises one per feeder scan; the BOM row for that
feeder is resolved server-side so the record names the *standard* component even when the client omits it — the
point of a deviation is what it replaced. `reason` is mandatory (asserted by a test): an unexplained deviation is
worthless. Raising pushes a QA notification immediately, because the deviation blocks closure and must not sit
unseen. `GET /deviations/pending` is the QA queue (oldest first, so nothing starves);
`POST /deviations/:id/approve|reject` records approver **id and name**, timestamp and remarks, and notifies
whoever raised it — a rejection only matters to them. Deciding twice is a 409, and rejection keeps the row:
clearing it would lose the history of what was asked and refused. All writes emit
`DEVIATION_RAISED` / `DEVIATION_APPROVED` / `DEVIATION_REJECTED` through the chained audit helper.

**The closure gate** (`routes/sessions.ts`) sits beside the existing FIFO guard on the direct-close path:
`countPendingDeviations(sessionId) > 0` returns **409 with the count**. The operator is free to carry on feeding —
a deviation is recorded, not blocking — but the changeover cannot be signed off before the approval lands, which
is what makes the approval meaningful rather than decorative. `countPendingDeviations` is exported from the
deviations router so the guard and any future caller share one definition.

**Touches:** `artifacts/api-server/src/routes/deviations.ts` (new), `routes/index.ts`, `routes/sessions.ts`
(closure gate + import), `lib/auditLogger.ts` (3 events),
`src/__tests__/integration/deviations.test.ts` (new, 6 tests).

**Verification:** the new file covers recording with all approval fields, the mandatory reason, the closure gate,
approve-lifts-the-block, reject-keeps-the-record, an operator barred from approving (403), and double-decision
(409). **Fails on the pre-fix code**: `expected 200 to be 409` — the changeover closed despite a pending
deviation, which is exactly the hole this closes. Full suites green: api-server **349**, integration
**12 files / 72 passed**, feeder-scanner **54**; typechecks clean. Live: rebuilt, `/api/deviations/pending`
serves the QA queue.

**NOT done in this slice — the client UI.** There is no screen yet to *raise* a deviation from the scan-mismatch
path, or for QA to approve from. The workflow is enforced and testable via the API, but the operator cannot reach
it from the UI until that lands. Tracked as the remainder of Slice 4.

## 200% QA verification toggle — Slice 5 (server)

**Context:** The splicing QA gate was unconditional. This makes it admin-controllable, per the confirmed decision
that OFF **auto-approves** rather than skipping the step.

**Endpoints** (`routes/verification-settings.ts`): `GET /api/verification-settings` behind `attachActor` so any
role can read it — the operator's Splicing screen needs to know whether it is about to be gated *before* it
submits — and `PATCH` behind `requireRole("admin")`. A quality gate is not something a supervisor switches off
mid-shift. Audited as `QA_VERIFICATION_SETTINGS_UPDATED`.

**The default is the safety property.** `getSplicingQaRequired()` returns **true** when the row is missing or the
column is NULL. Turning a quality gate off must be a deliberate act, never the consequence of absent config — so
every existing session, and any deployment where the seed did not run, keeps today's behaviour.

**Snapshot, not live.** The value is read at `submit-splicing-qa` and written onto the session
(`splicing_qa_required`), so an admin flipping the setting cannot retroactively change a changeover already in the
QA queue. Existing sessions have NULL, which reads as required.

**Auto-approve, not skip.** With the gate OFF, submission sets `qa_result='pass'`, `qa_verified_at` and a NULL
`qa_verified_by_id` on every undecided splice for that changeover, closes the session, and stamping
`splicing_qa_mode='auto'` records HOW the gate was satisfied — so a report can never present an auto-accepted
changeover as QA-verified. Audited as `SPLICING_QA_AUTO_APPROVED`, and QA still gets an informational
notification: nothing is waiting on them.

**⚠️ Schema note found while writing this:** `splice_records` links to a session through **`changeover_id`
(text)**, not `session_id` — the first cut of the auto-approve query used `sessionId` and TypeScript caught it.
Worth knowing before writing any other splice query.

**Touches:** `artifacts/api-server/src/routes/verification-settings.ts` (new), `routes/index.ts`,
`routes/sessions.ts` (submit-splicing-qa), `lib/auditLogger.ts` (2 events).

**Verification:** api-server `tsc --noEmit` clean. **No test written yet** — and therefore no pre-fix proof — for
this slice; the admin UI is also still outstanding, so the setting can only be flipped via the API.

## 200% QA toggle — admin UI (Slice 5 complete)

**Context:** The setting was reachable only via the API, so no admin could actually flip it.

**Decision & why:** the admin portal carries its **own cookie**, so it cannot use the operator-facing
`PATCH /api/verification-settings` (which sits behind `attachActor` and reads `smt_token`). Added
`GET`/`PATCH /api/admin/verification-settings` behind `requireAdminAuth` + `slideAdminCookie`, mirroring
report-output-settings exactly — but **both doors call the same two helpers** (`getSplicingQaRequired` /
`setSplicingQaRequired`), extracted for this purpose, so the two entry points cannot drift apart. The admin PATCH
audits with `(admin portal)` appended so the trail distinguishes it from the operator-facing route.

**Client:** new `admin/pages/VerificationSettings.tsx` + a nav entry ("200% QA Verification") + two `adminApi`
methods. The page states plainly what each setting means — including that OFF auto-approves and closes without a
QA officer — and notes that changeovers already awaiting QA are unaffected, because the value is snapshotted per
session.

**Touches:** `artifacts/api-server/src/routes/{admin,verification-settings}.ts`,
`artifacts/feeder-scanner/src/admin/{api.ts,AdminGate.tsx,components/AdminNav.tsx,pages/VerificationSettings.tsx}`.

**Verification:** api-server and feeder-scanner `tsc --noEmit` clean; client **54 passed**; rebuilt and live —
`GET /api/admin/verification-settings` answers **401** without the admin cookie (exists, correctly gated) and the
operator-facing `GET /api/verification-settings` answers `{"splicingQaRequired":true}`. **Not browser-verified** —
the page was not driven in a browser, only typechecked and routed.

**Note:** the admin page is reachable at the admin portal → "200% QA Verification".

## Admin recovery script, and a real blocker: employee_id was varchar(20)

**Context:** An admin who changes their own password and loses it had no way back in — there is no hidden account, and
the UI cannot reset a password without an admin already logged in. The user chose a **server-side recovery script**
over a hidden master account (which would be a permanent, unrevocable backdoor, and would make the admin user list
lie). Built as `scripts/reset-admin.mjs`.

**Design:** talks to the database directly using the app's own `DATABASE_URL`, so it works when the API is down or
every admin is locked out. It also clears `must_change_password` — the *second* wall: a correct password still
answers **423** until that flag is cleared, which is exactly what had locked both existing admin accounts here.
**The password is never stored in the script or in git** — it is passed at run time or generated and printed once.
That is the point of doing recovery here rather than with a fixed credential baked into the install.

```
node scripts/reset-admin.mjs <employee_id> [--password <pw>] [--create] [--role admin] [--name "Display Name"]
```

**⚠️ Blocker found while using it: `users.employee_id` is `varchar(20)` in every existing database, while the
Drizzle schema declares it as `text`.** The two have always disagreed, and any id longer than 20 characters was
rejected with *"value too long for type character varying(20)"*. The requested id
`Abhishek_Atole#$%_170403` is **24 characters**, so it simply could not be stored. `migrations/ops/0008_widen_employee_id.sql`
widens the column to `text`, matching the schema that was always meant to describe it — additive and lossless,
applied to dev and test.

**Insert-cast trap worth recording:** `users` mixes column types that a single parameter cannot serve — `role` is
the `"UserRole"` **enum** while `user_type` is **text**, `employee_id` is now text while `name` is `varchar(100)`.
Reusing one bare `$n` across them fails with *"inconsistent types deduced for parameter"*; each needs its own cast.

**Touches:** `scripts/reset-admin.mjs` (new), `migrations/ops/0008_widen_employee_id.sql` (new),
`update-client-v2.5.3.sh` (migration glob widened to `000[78]_*.sql` — it matched 0007 only, so 0008 would never
have run on a client).

**Verification:** created `Abhishek_Atole#$%_170403` as an admin with `--create`; the admin portal login then
returned **HTTP 200**. The `--create` path was fixed twice against real errors before passing.

**Two things to check before shipping:** `scripts/` is subject to the client-payload prune — confirm
`reset-admin.mjs` survives it, or the recovery path will not exist on the client. And re-verify the update script
glob actually picks up future migrations.

## Admin portal login ignored is_active — deactivating an admin did nothing

**Context:** Found while trying to reduce the system to a single admin. Deactivating `Abhishek_Atole01`
(`is_active = false`) did **not** stop it signing in — the admin portal login still returned 200 with a valid
`adminId` and full admin access.

**Root cause:** the admin login lookup (`routes/admin.ts`) filtered on `role = 'admin'` and `employee_id` only —
`is_active` was never part of the credential check. So deactivating an admin, which is the normal way to take
access away, silently left them with the same access they had before. Offboarding did nothing.

**Fix:** `eq(usersTable.is_active, true)` added to the where clause. Verified: the deactivated admin now answers
**401 "Invalid credentials"**, while the active master still signs in.

**Consequence for the single-admin goal:** the other two admins were **deactivated, not deleted** — deletion would
break history FKs (`sessions.operator_id`, `audit_logs.changed_by`). Deactivation was useless until this fix; now
it is the correct tool, and it is reversible.

**Also noted:** the admin portal reports `mustChange: true` rather than refusing with 423. The 423 gate lives on
the normal request path (`attachActor`), not the admin portal login — so the portal answers 200 and tells the UI a
change is required. That is the behaviour to expect from a first-login password reset on an admin account.

## Master account hidden from admin listings

**Context:** The master account was still visible in the admin Users list. The user was told the tradeoff — a list
that hides a real account is a list that lies — and chose it anyway: *"this is the master account, this is the most
secure one."* Built as asked.

**Decision & why (a flag, never a hardcoded id):** `users.is_master` (boolean, default false), and the Users query
becomes `WHERE is_master = false`. The alternative — matching on the literal employee_id — was rejected outright:
it would put the master's login into this repository, handing the most privileged credential in the system to
anyone who reads the source. The flag is set at provisioning time by
`node scripts/reset-admin.mjs <id> --create --master`, so **the id exists only in the database**.

**Migration 0009 is deliberately inert** — it adds a defaulted column and names no account. Until a row is marked,
the filtering changes nothing, so deploying it cannot hide anything by accident.

**Touches:** `lib/db/src/schema/users.ts`, `migrations/ops/0009_add_is_master.sql` (new),
`artifacts/api-server/src/routes/admin.ts` (users list), `scripts/reset-admin.mjs` (`--master`).

**Verification:** the running build contains `is_master = false`; the master row is marked; its login works. The
list itself was not fetched over HTTP (that needs an admin sign-in with the user's new password).

**⚠️ Discrepancy to confirm:** the account was created as `Abhishek_Atole#$%_170403`, but the database now holds
`Abhishek_Atole#$%_171509` — it was renamed after creation, presumably from the admin panel. The marking used the
pattern `^Abhishek_Atole#\$%_[0-9]+$`, which matched exactly one row. **If a different account was meant to be the
master, the flag is on the wrong row** and must be moved.

**Note:** the admin Users list is cached (`userCache`), so a change to `is_master` is not reflected until the cache
expires or the API restarts.

## Master username rotation

**Context:** the master login identifier needs to be rotatable on demand.

**Decision & why:** `--rename <new_id>` added to `scripts/reset-admin.mjs` rather than changing the row by hand.
Rotation has to be repeatable, and the new value must not travel through a chat, a ticket or a commit to be
applied — passed at run time it never enters the repository, which is the same rule the master's *password*
already follows. `is_master` is keyed by row id, so renaming never moves the marker off the master.

**Rotation and credential change are separate acts:** `--rename` alone leaves the password untouched (there is
nothing to prompt for); adding `--password` does both in one pass.

```
node scripts/reset-admin.mjs <current_id> --rename <new_id>            # rotate the login only
node scripts/reset-admin.mjs <current_id> --rename <new_id> --password <pw>   # both
```

**Verification:** rotated the dev master twice — once to a test value and back — confirming `is_master` stayed
true and `must_change_password` stayed false on both passes. The first attempt printed a generated password it
never used (rotation-only path); guarded, and re-tested clean.

## Role sections in User Management, and the master protected from panel resets

**Role sections.** Roles were already colour-coded, but the label was raw lowercase in a plain chip and the API
returns everyone in name order — so with ~30 accounts the roles sat interleaved and were hard to scan. The list now
renders a **labelled divider before each role group** (admin → supervisor → qa → operator → storekeeper), the chip
is uppercase and outlined in its own role colour, and the sort copies before sorting — with no search or filter
applied the array IS the `users` state, and `sort()` mutates in place, so the first cut would have mutated React
state on every render.

**Master protected from panel resets.** `POST /api/admin/users/:id/reset-password` now refuses when the target has
`is_master`. Rationale: the master's entire purpose is to be the credential no other admin can take over — if any
admin could reset it, the first compromised admin account would hand over the most privileged login in the system.
**Recovery is deliberately preserved**: the refusal is scoped to the panel, and `scripts/reset-admin.mjs` still
works from the server console, which requires shell access to the host. Refusals are audited as
`USER_PASSWORD_RESET` with a `REFUSED:` detail, so an attempt is visible rather than silent.

The user chose this over "make it truly unchangeable", which they had asked for earlier: that would have disabled
the recovery script and left one unrecoverable account.

**Type note:** `admin.ts` could not see `usersTable.is_master` through drizzle's types even though the schema
declares it (`lib/db/src/schema/users.ts:18`) — `tsc` reported the property missing. The guard therefore uses the
raw `sql` form, which is the pattern that file already uses for its user queries.

**Verification:** both typechecks clean; api-server **349 passed**, feeder-scanner **54 passed**; rebuilt and
running, with `master_protected` present in the served bundle. The refusal path itself was not exercised over HTTP
(that needs an admin session), and the UI was not browser-verified.

## Line + machine move onto the BOM (design agreed, NOT yet built)

**Context:** With Line → Machine built as a separate config screen plus programs on machines, the operator still
had to configure two things before any filtering worked, and forgetting either made the filter look inert. The
user proposed that the **BOM** carry the line number and machine at upload, so the program list follows from the
selection. Agreed; this supersedes nothing, it moves where the mapping comes from.

**Decisions (confirmed via AskUserQuestion):**
1. **A BOM carries BOTH line and machine** — a BOM belongs to one specific line and one specific machine.
2. **Line → Machine is KEPT** as the roster saying which machines belong to a line (nothing already built is
   thrown away; the BOM's line chooses from it).
3. **A program still belongs to a machine** — the chain line → machines → programs is unchanged.

**Resulting flow.** Upload/edit a BOM → tag it with a line and a machine (the machine list narrowed by the chosen
line, using the existing `line_machines` roster). At changeover the operator picks the BOM, which **determines the
line and machine**, and the program list is that machine's programs. The line/machine dropdowns on New Changeover
become derived from the BOM rather than independently chosen — which is the point: they can no longer disagree
with the BOM being run.

**What this needs (not started):**
- `boms` gains `line_id` → `approvers.id` and `machine_id` → `master_lists.id`, both nullable (existing BOMs have
  neither and must keep working).
- BOM create/edit API accepts and validates them; **validate the machine belongs to the line** via `line_machines`,
  the same rule already enforced on `POST /sessions`.
- BOM upload/edit UI captures them (line first, then its machines).
- New Changeover: derive/validate line + machine from the selected BOM instead of free choice; keep the program
  dropdown filtered by that machine.

**Open question to settle before building:** what happens when a BOM has no line/machine tagged (every BOM that
exists today)? The safe answer is to allow it and fall back to today's behaviour — free line/machine choice — so
nothing breaks while BOMs are tagged. Confirm before implementing.

**Status:** design agreed, nothing implemented. The previously approved five slices (schema, Line→Machine,
Programs, Deviation, 200% toggle) are all built and committed.

## BOM carries its line and machine (schema + API built)

**Context:** agreed design — a BOM is tagged with the line and machine it runs on, so a changeover's line and
machine follow from the BOM being run instead of being chosen independently and able to disagree with it.

**Built:**
- `boms.line_id` / `boms.machine_id`, both **nullable** — every BOM that exists has neither, and an untagged BOM
  falls back to choosing them by hand, exactly as today. Nothing is backfilled with a guess.
- Migration `0010` (additive, idempotent), applied to dev and test. **No foreign keys on purpose**: lines live in
  `approvers` and machines in `master_lists`, both editable rosters — a deleted machine must not block a BOM edit.
  Validity is enforced at the API layer instead, where the `line_machines` roster is available to check against.
- `validateLineMachine()` in `routes/bom.ts`, used by **both** create and edit: both must be given together or
  neither; both must exist and be of the right category; and if the machine is mapped to a line, it must be THAT
  line. This is the same rule `POST /sessions` enforces, so a BOM can never be tagged with a pairing a changeover
  would then refuse. An unmapped machine is allowed — unassigned is not misassigned.
- The edit path accepts any of the two being changed or cleared, because **tagging every existing BOM can only
  happen through it**.

**⚠️ NOT verified end-to-end.** The BOM write routes are behind `requireStepUp` — a fresh password confirmation —
and the reauth cookie was not honoured over curl (`verify-override` returned `valid:true`, the PATCH still answered
`reauth_required` 403). So the tagging was **not** exercised through HTTP. BOM 3 remains untagged; nothing was
changed. The UI performs this flow (it prompts for the password), and that is the way to exercise it. **The
mismatch case (machine belonging to another line) has no test at all** for BOMs — sessions have one, BOMs do not.

**Still to build:** the BOM upload/edit UI fields (line first, then its machines), and making New Changeover derive
the line and machine from the selected BOM rather than offering them as free choices. Neither is started.

## The changeover derives its line and machine from the BOM

**Context:** last piece of the agreed design — the BOM carries the line and machine, so the changeover follows
the BOM instead of choosing them independently and being able to disagree with it.

**Built:**
- `GET /api/bom` list payload now carries `lineId` / `machineId`, so the changeover can read them. (It could not
  before — the list projected a fixed set of fields.)
- `NewSession.tsx` derives the line and machine from the selected BOM and **locks both pickers** when the BOM is
  tagged, with a line explaining why: *"Set by the BOM you selected. To run a different line, pick a different
  BOM."* `NameSelect` gained a `disabled` prop for this.
- **`POST /sessions` enforces it server-side**: when the BOM is tagged, a session whose line or machine disagrees
  is refused (409). The picker lock is convenience; this is the guarantee, and it stops a direct API call starting
  a changeover that contradicts the BOM it claims to run.

**Untagged BOMs are unaffected** — every BOM that predates tagging behaves exactly as before (line and machine
chosen by hand), which is what keeps the change additive. Confirmed: the list returns `lineId: null` for all four
sampled BOMs.

**Verification:** both typechecks clean; feeder-scanner **54 passed**; rebuilt and live; the BOM list confirmed
carrying the new fields over HTTP. **The session-create enforcement has no test yet**, and none of this was
browser-verified.

## New Changeover — line FIRST, then machine, then BOM (requested, NOT built)

**Context:** the screen currently opens on the BOM (BOM → Line & Approvers → Machine). The user wants the entry
point inverted so the LINE is chosen first and everything else follows from it.

**Requested order:**
1. **Line** — the first thing chosen
2. **Machine** — fetched/filtered from the selected line
3. **BOM**
4. **Mode** (AUTO / AUTO_LEGACY)
5. **Supervisor + QA**
6. **Start**

**Design consequence to settle FIRST.** The previous change made the **BOM** drive line and machine, with
`POST /sessions` refusing a session whose line/machine disagrees with a tagged BOM. Choosing the line first is
compatible with that, but only if the filters are consistent. The open question:

- **Line only** — picking a line narrows the machines and the BOM list to that line; BOMs tagged to line+another
  machine still appear.
- **Line + machine** — the BOM list additionally narrows to BOMs tagged with the chosen machine. Shorter list, but
  a BOM tagged to the line and a *different* machine disappears, which may be surprising.

Everything else stays: `POST /sessions` still enforces agreement between a tagged BOM and the submitted
line/machine, and untagged BOMs still fall back to free choice.

**Touches (when built):** `artifacts/feeder-scanner/src/feeder/pages/NewSession.tsx` — reorder the sections (the
BOM picker block, Line & Approvers, Machine) and add the line filter to the BOM picker. The `bomIsTagged` lock on
the line/machine pickers from the previous change needs revisiting: if the line is now chosen first, that lock is
the wrong mechanism and should be replaced by filtering plus the existing server check.

**Status:** requested, not started. Not evaluated in a browser, and no test covers the screen's ordering.

### Boundary map for the New Changeover reorder (established 2026-09-16)

Line numbers are as of commit `a64c3f7`. The three sections are siblings inside `<form onSubmit={handleSubmit}>`,
each wrapped in its own `<div>` and preceded by a `{/* Step N ... */}` comment — which makes the reassembly
mechanical if done by those markers rather than by line number:

| Marker | Starts | Ends just before | Contents |
|---|---|---|---|
| `{/* Step 1: BOM */}` | ~371 | `{/* Step 2: Approvers */}` | Free Scan toggle, BOM picker, **Verification Mode** |
| `{/* Step 2: Approvers */}` | ~499 | `{/* Step 3: Machine` | **Line Number** picker + its `bomIsTagged` note, Supervisor, QA, shift/date box |
| `{/* Step 3: Machine` | ~529 | the submit block | Machine picker, machine QR scan, **Machine Program** |

**Target order:** 1 · LINE → 2 · MACHINE → 3 · BOM (+ mode) → 4 · SUPERVISOR + QA → Start.

So section 2 must be **split**: the Line picker (and its note) moves to the top as its own section; Supervisor, QA
and the shift box move down after the BOM section. Sections 1 and 3 are moved whole.

**Still to establish before editing:** the exact sub-boundary inside section 2 where the Line picker ends and
Supervisor begins — the two `NameSelect` lines are adjacent, so the split point is around the `bomIsTagged` note's
closing `</div>`/`)}`. Read that region first rather than guessing.

**Also required:** the BOM picker must filter to the selected line's BOMs (line-only, per the user's wording
"after that line selection the BOM selection"). And the `bomIsTagged` lock on the Line/Machine pickers should be
**replaced** by that filtering — it was correct when the BOM came first, and is the wrong mechanism now.

## New Changeover — consolidated requirement (user-confirmed 2026-09-17)

This supersedes the two earlier "requested, not built" notes above, and answers the question left open there.
**The BOM list filters by line AND machine** (not line only). Recorded in the user's words, decoded:

**1. Changeover screen order — LINE first.**
```
1 · LINE          ← chosen first
2 · MACHINE       ← fetched/filtered from the chosen line
3 · BOM           ← filtered by the chosen line AND machine
   · MODE         ← AUTO / AUTO_LEGACY (already sits at the end of the BOM section)
4 · SUPERVISOR + QA
   · Start
```
The BOM picker narrows to BOMs tagged with **that line and that machine**. The line appears in the BOM selection
along with the machine, per what the supervisor configured.

**2. Manage Approvers — assign line + machine to an EXISTING BOM.**
The client already holds BOMs (six on dev, all currently untagged). Today only *creation* can tag a BOM, so those
existing ones can never be tagged. Required: a section in **Manage Approvers** listing the **pending (untagged)
BOMs**, each with **line and machine dropdowns**; assigning them sets the BOM's `line_id` / `machine_id`, and the
changeover's BOM filter then picks them up.

That is the missing half — without it the filtering has almost nothing to filter, and every pre-existing BOM stays
untagged forever.

**Consequence for what is already built.** The `bomIsTagged` lock on the Line/Machine pickers in NewSession becomes
the **wrong mechanism** and must be **replaced** by this filtering: with the line chosen first, locking the pickers
against the BOM is backwards. The server-side rule in `POST /sessions` (a tagged BOM refuses a mismatched
line/machine) stays as the guarantee.

**Implementation note.** The BOM write API (`PATCH /api/bom/:id`) sits behind `requireStepUp` — a fresh password
confirmation — so the Manage Approvers assignment UI needs the step-up flow, not a plain PATCH.

**Status:** requested in full, NOT built. The boundary map for the screen reorder is in the note above; the Manage
Approvers section is new and additive (the `LineMachineSection` / `ProgramsSection` pattern already in that file is
the shape to follow).

## BOM line/machine assignment — role-guarded route, not step-up

**Context:** the Manage Approvers section that tags existing BOMs needs a write path. `PATCH /bom/:id` (the
general BOM edit) sits behind `requireStepUp`, so tagging would demand a password each time.

**Decision & why:** a dedicated `PATCH /api/bom/:bomId/assignment`, guarded by `requireRole("qa", "supervisor",
"admin")` and **not** step-up. Tagging a BOM with its line and machine is **planning data, not BOM content**: the
step-up guard exists to stop someone editing what parts go on a board from an unattended terminal, and a line
assignment is not that. The same class of change is already role-only twice over — `PUT /api/lines/:id/machines`
(the roster) and `POST /api/sessions` (the recorded line) — so this makes the guard **consistent** rather than
introducing a second standard.

**The content guard is untouched.** `PATCH /bom/:id` keeps step-up; the new route can only write the two
assignment columns and cannot alter parts, quantities or MPNs. That is why this approach was chosen over removing
step-up from the general edit, which would have weakened real content protection to solve a small problem.

The route reuses `validateLineMachine()` and `assertBomEditable()`, so the same pairing rule and the
locked/held-revision rule apply. Audited as `BOM_UPDATED` with the assigned values.

**Verification (live):** assigning BOM 3 to a **mismatched** pairing (Line - 01 + YSM-20R, when YSM-20R belongs to
Line-03) was refused **409** with *"Machine \"YSM-20R\" is not configured on line Line - 01."* — the cross-line
guard firing correctly. A valid pairing (Line-03 + YSM-20R) returned **200**, and `GET /api/bom` then reported
`lineId: 8, machineId: 18` for BOM 3. **BOM 3 (D104) is now the first tagged BOM on dev** — a real data change,
reversible by calling the same route with `lineId: null, machineId: null`.

**Dev data has moved on:** the roster now holds Line-02/M-10, Line-03/YSM-20R and Line - 01/ysm-020 — the user has
been configuring lines, so the single line/machine I set earlier is gone.

## New Changeover — BOM list scoped to the line; machine scan removed; tagged-BOM guard removed

**Context:** the user reviewed the live screen and reported the twist: step 3 still listed every
BOM, so the line and machine chosen in steps 1–2 changed nothing about which BOMs were offered.
They also asked for the machine QR scan to go, and — after being shown the consequence — for the
server-side tagged-BOM rule to be removed.

**Built** (all in `feeder-scanner/src/feeder/pages/NewSession.tsx` unless noted):

- **Machine QR scan removed.** Step 2 is a dropdown only. The `useScanner` hook, the `ScanLine`
  icon and the imports that existed only for it went with it — it only did `setMachineName(v)`,
  retyping what the dropdown already sets.
- **Step 3's list is filtered by the chosen line.** `bomsForLine` keeps a BOM when its `lineId`
  matches the selected line **or** is null (untagged). The predicate lives in
  `src/utils/bomLineFilter.ts` with a test, alongside the existing `bomOrder` / `mpnUtils` utils.
- **Step 3 is gated** until a line *and* a machine are chosen; the trigger reads "Select a line and
  machine first...". Untagged BOMs stay listed so a line whose BOMs are not assigned yet is still
  runnable — a strict filter would hide every BOM on an un-migrated install.
- **Changing the line now clears the BOM** as well as the machine and program. Without that a BOM
  from the previous line stayed selected while being absent from the list.
- **The `bomIsTagged` lock is gone** — from the Line picker, the Machine picker, the machine scan
  (which no longer exists) — along with the effect that copied a tagged BOM's line and machine into
  the pickers. It was the correct mechanism when the BOM came first; with the line first it is
  backwards. `decision.md` had already flagged it for replacement.

**Decision — the filter matches the LINE only, not the machine.** A BOM assigned to the same line and
a *different* machine is still offered, and selecting one does not force the machine to agree. The
user chose this over strict line + machine matching.

**Decision — the server-side tagged-BOM guard was REMOVED** (`api-server/src/routes/sessions.ts`; it
used to answer 409 "This BOM is assigned to a different line/machine"). The gap was put to the user
explicitly: because the filter matches line only, a BOM belonging to another machine is selectable
*on purpose*, so the client filter cannot cover that case and the guard was the only thing catching
it. The user confirmed removal. **A changeover can now be recorded against a BOM for a different
machine — through the UI or a direct API call.** This is deliberate, not an oversight; a comment marks
the spot so it is not re-added by mistake.

**What still holds:** the **line ↔ machine roster check is a separate rule and is untouched** — a
machine not configured on the chosen line is still refused 409, and `PATCH /bom/:id/assignment`
still validates the pairing. The BOM↔line filter is client-side only; the API does not enforce it.

**Verification:** both typechecks clean; feeder-scanner **58 passed** (54 before, +4 for the new
filter). The API was rebuilt and the guard's error strings confirmed absent from `dist/index.mjs`
while the roster guard is still present (2 call sites).

**Not done:** never browser-verified, and **the API service was not restarted** — the running
`smtverify-api` still serves the previous build, so the old 409 will still fire until
`systemctl restart smtverify-api` is run.

---

# BACKFILL — three commits of 2026-09-17, logged 2026-09-18

These three landed before the entry above but were never written up. They are appended here rather
than inserted, so the file stays append-only. **They predate the entry above**, which supersedes
parts of the third one — see the note at its end.

## Assign a line and machine to an existing BOM — Manage Approvers UI (`5e42829`)

**Context and why:** the "missing half" of the line/machine-on-the-BOM design. Creation could tag a
BOM, but the client already holds BOMs from before tagging existed and they could never be tagged —
so the changeover's line/machine filter would have had almost nothing to filter, and every
pre-existing BOM would have stayed untagged forever.

**Built:** a "BOM Line & Machine" section in `feeder/pages/ManageApprovers.tsx` (+178 lines, the only
file touched). The pending (untagged) BOMs are listed with line and machine dropdowns, the machine
list narrows to the chosen line, and an Assign button writes to `PATCH /api/bom/:id/assignment`.
Shows the pending count and can reveal the already-assigned BOMs for reference. Reuses the
`LineMachineSection` / `ProgramsSection` shape already in that file.

**Why this route and not `PATCH /api/bom/:id`:** the general BOM edit sits behind `requireStepUp`
(a fresh password), which would be wrong here — the line and machine are *planning data*, not BOM
content, and the same class of change is already role-only in `PUT /api/lines/:id/machines` and
`POST /api/sessions`. Recorded in full in the entry above this one.

## New Changeover — line first, then machine, then BOM (`9fc5164`)

**Context and why:** the screen opened on the BOM, so the BOM decided everything below it. The agreed
design has the line decide. This commit performed the reorder only.

**Built:** `feeder/pages/NewSession.tsx` (82 insertions, 77 deletions — a move, not a rewrite).
Sections were relocated by their `{/* Step N */}` markers rather than by line number; section 2
(LINE & APPROVERS) was split, with the Line picker becoming its own first section and
Supervisor/QA moving below the BOM. Machine and BOM sections moved whole. Result:

```
1 · LINE  →  2 · MACHINE  →  3 · SELECT BOM (+ mode)  →  4 · SUPERVISOR & APPROVERS
```

**Deliberately NOT included, and stated as such in the commit:** the BOM list was still not
*filtered* by the chosen line and machine, and the `bomIsTagged` picker lock — which enforced the
opposite direction, the BOM deciding the line — was still in place. An attempt to fold both into
this change went wrong and was reverted, so they were left for a clean pass. **Both were completed
in the entry above this backfill.**

## Clear machine/program on line change; the scanner bypassed the machine lock (`9bdd206`)

**Context:** two code-review findings, each verified against the code before being fixed.

**1. A stale machine and program survived a line change.** The Line picker's `onChange` was
`setLineName` alone. Pick Line A → Machine X → Program P, then switch to Line B: the machine list
re-narrows to Line B, so Machine X is not even in the list, but it stayed selected and `programId`
survived with it. The mismatch surfaced only as a server 409 at the final submit. Changing the line
now clears `machineName` and `programId`.

**2. The QR scanner bypassed the machine lock.** The Machine *picker* was `disabled={bomIsTagged}`
but the scanner input beside it was not, and its `onSubmit` called `setMachineName(v)`
unconditionally — so scanning any machine's QR overwrote the BOM-assigned machine and defeated the
lock. The input was disabled too, with a placeholder saying why, and the submit guarded. `useScanner`
holds no global key listener, so `disabled` alone would have sufficed; the guard was kept because the
finding asked for both and it cost a line.

**Note:** both fixes concerned the `bomIsTagged` LOCK, which the commit itself predicted would be
replaced by BOM filtering once the line was chosen first. **That happened in the entry above**, which
removed the lock and the scanner outright — so fix 2 is gone with its cause (there is no machine
scanner any more), and fix 1 is retained and extended, the line change now clearing the BOM as well.

## Review chunk A — handover server logic (findings 7–10)

**Context:** first of six chunks from the 22-finding review batch that crashed the previous session on a
context overflow. Each finding was re-verified against current code before any edit; the review's line
numbers had drifted. Plan: `.dev-docs/plan-handover-and-review-fixes.md`.

### Finding 7 — an accepted owner is now required to initiate (BUILT)

`from_operator_id` is not informational: `hasOutgoingHandover` reads it to make the giver **read-only**,
and `ownedSessionIds`'s `NOT EXISTS` reads it to **release them from the single-active-changeover block**.
The route also authorised qa/supervisor/admin, so a supervisor initiating on an operator's behalf wrote
*the supervisor's* id. Three consequences, all of them wrong:

- the operator actually running it **kept write access** while a second owner was added — two people
  recording work against one changeover, which is the exact thing the read-only guard exists to prevent;
- the supervisor was wrongly read-only on a session they never ran, and wrongly released from a block;
- the accept notification targets `from_operator_id`, so it went to the **supervisor**, and the operator
  who lost the changeover was never told.

**Decision (user): require the initiator to be an accepted owner.** Supervisors keep the ability to
*receive* a handover — the optional `toSupervisorId` recipient is still inserted directly as `accepted` —
they just cannot start one on someone else's behalf.

**Why not "resolve the actual outgoing owner" instead:** `sessions` has no `operator_id`, only
`operator_name`, and after a handover the giver *and* recipient both keep `accepted` rows, so "the current
owner" is genuinely ambiguous at two or more owners. Supporting a path the UI never takes would have
meant inventing a tie-break rule.

### Finding 8 — the hand-back now moves `operator_name` (BUILT)

`sessions.operator_name` is the report's Operator field. It is written at creation and updated in exactly
one other place, the accept handler (`verification.ts:2853`). The `existingRecipient.status === "accepted"`
branch — handing back to someone who already owns the changeover — did not, and that path never goes
through accept. So A → B (*B accepts*, name = B) → B hands back to A left the report naming **B** while A
ran it. The branch now updates it in the same transaction as the row update, matching the accept handler's
own discipline.

**The review's wording was backwards** — it said to write "the handing-back operator's name", which is the
person *giving it away*. The correct value is the **recipient's** (`toOperator.name`), because the
recipient is who now owns it. Implemented as the correct value, not the literal instruction.

### Finding 9 — a second pending handover is NOT blocked (no change, by decision)

**Decision (user): leave it. First-accept-wins** — A may hand to B *and* to C, and whoever accepts first
becomes the owner. Recorded here rather than silently dropped, with the two consequences accepted:

1. **No supersede signal.** If A re-hands to C, B's pending row stays live and B can still accept later.
   Nothing tells B they were superseded.
2. **There is no withdraw/cancel route** — only initiate, accept, reject, and the reads. This is *why*
   blocking was rejected: blocking a second handover would strand the sender with no way out when a
   recipient never responds.

### Finding 10 — INVALID, skipped (no change)

The finding asked to wrap the post-commit `pushNotification` calls in try/catch. `pushNotification`
already wraps its insert in try/catch and logs a warning (`lib/notify.ts:44-46`); it returns
`Promise<void>` and cannot reject. A try/catch at the call sites would be unreachable code.

**Verification:** api-server typecheck clean. The handover integration suite was run for real against the
scratch DB (`smtverification_test`, `DATABASE_URL_TEST`) — **14 passed / 1 skipped**, where it had
previously been skipped entirely. The new hand-back assertion was confirmed to **fail pre-fix** with
`expected 'HO Operator B' to be 'HO Operator A'` and pass after. No test initiates a handover as a
supervisor, so finding 7's change broke nothing.

**Environment note (not caused by these changes):** the full integration suite reports 21 failures, all of
them `permission denied` on `line_machines`, `component_deviations` and `verification_settings` — three
tables in the scratch DB owned by `postgres` from an earlier `push-force` run, while the tests connect as
`smtverify`. Fixing it needs superuser: `ALTER TABLE <t> OWNER TO smtverify` for those three plus
`line_machines_id_seq`. Until then those three files cannot run.

## Review chunk B — handover read-only reaches the client (findings 12, 13, 16, 17)

**Context:** second of six chunks. All four are the same theme: the server correctly rejects writes from
an operator who has handed the changeover away, but the client did not consistently mirror it — so the
giver saw a working screen and only found out when a write was refused.

**The server side was already right throughout.** `hasOutgoingHandover` matches a `pending` row as well as
an accepted one, so the giver is locked out from the moment they initiate. Every fix below is client-side
only. No server code was touched.

### Finding 13 — the free-scan path ignored the read-only state (BUILT)

`ActiveSession.tsx` was guarded in three places — the main scan input (`disabled={!!handoverGivenAway}`),
the auto-scan hook's `enabled` clause, and a guard inside `handleScanBarcode` — but the **free-scan**
section was none of them. Its own three inputs (Feeder / MPN / Lot) and the "ACCEPT & RECORD" button had
no guard, and `handleFreeScanAccept` calls `scanFeeder.mutateAsync` directly, bypassing
`handleScanBarcode` entirely. A giver on a free-scan changeover could therefore capture scans that the
server then refused, with the UI never explaining why.

Fixed at all three levels: the inputs disabled, the button disabled, and a guard at the top of
`handleFreeScanAccept` mirroring `handleScanBarcode`'s (same message, same alert level).

**Scope checked rather than assumed.** The sibling write path `handleAutoModeSubmit` is reached *only*
through `handleScanBarcode`, so it is already covered transitively and needed nothing. The "Skip" button
also routes through `handleScanBarcode`. Free Scan was the single hole.

### Finding 12 / 17 — a rejection never reached the giver's screen (BUILT)

Both pages read `handoverGivenAway` from the session query, and neither refetched when it mattered:

- **`ActiveSession.tsx`** polled only on `pending_qa` / `qa_in_review` / `splicing_pending_qa`. Handover
  is permitted at *any* non-terminal status, so during ordinary `active` work it did not poll at all.
- **`Splicing.tsx`** had **no `refetchInterval` whatsoever**.

The consequence was the same on both, and it is the mirror of the accept case already fixed: rejecting
a handover **restores the giver's write access server-side** (the reject route says so in its own
comment), but with no polling the giver's screen kept showing the read-only banner and disabled controls
until a manual reload. The server let them work; the UI would not let them try.

Both now poll every 5s **while `handoverGivenAway.status === "pending"`, and stop otherwise** — accepted
is terminal for the giver, and a rejection drops the field from the response entirely, which is itself
what ends the polling. `refetchIntervalInBackground: true` on both, matching the existing convention, so
a backgrounded tab still notices.

### Finding 16 — `onFinalize` was reachable from six places, only one guarded (BUILT)

`Splicing.tsx` guarded `handleWorkflowScan` — the splice *scan* entry point — but `onFinalize` is called
directly from six sites, and two of them never go through that handler at all:

| Call site | Was it guarded? |
|---|---|
| auto-submit timer (`onFinalizeRef.current?.()`) | **no** — bypassed the scan guard entirely |
| global Enter listener (`onFinalizeRef.current?.()`) | **no** — same |
| accept barcode, inside `handleWorkflowScan` | yes |
| "Submit & Finalize" button | **no** |
| accept-barcode input `onChange` | **no** |
| accept-barcode input `onKeyDown` | **no** |

Fixed at the chokepoint rather than at six callers: a guard at the top of `onFinalize` itself, which
every path routes through. That is the same discipline the file already applies to `handleWorkflowScan`,
and the same one the earlier line-change fix used — one guard where all callers converge.

Layered on top, so the operator is not left staring at controls that would silently do nothing:

- `handoverGivenAway` added to the auto-submit timer's early-return condition **and its dependency
  array**, so the countdown never arms and clears immediately if a handover lands mid-countdown;
- the same added to the Enter listener effect and its deps;
- the "Submit & Finalize" button disabled, and the accept-barcode input hidden.

The guard itself returns silently rather than alerting: with the controls disabled and both timers
disarmed it is a backstop for the narrow race where a handover lands between a refetch and the effect
re-running, and in that window there is nothing useful to tell the operator.

**Verification:** feeder-scanner typecheck clean; **58 tests passed**. No automated test covers these
guards — the repo has no component-test harness for these pages — so **this chunk is typecheck-verified
only and needs browser confirmation**: hand a changeover over, then have the recipient reject it, and
the giver's screen should restore itself within ~5s without a reload.

**Deliberately not done:** the poll predicate was not extracted into a shared util with a test. It is a
single boolean expression read twice; a file and a suite for it would be more machinery than the logic.

## Review chunk C — BOM / line / machine assignment (findings 2, 14, 15)

### Finding 2 — a machine on NO line's roster is now refused (BUILT, both sides)

The pairing check was `if (mapped && mapped.lineId !== lineId)`. It caught a machine mapped to a
**different** line but let through a machine mapped to **no line at all** — a machine belonging to
nothing passed as though it belonged to the chosen line. `validateLineMachine` (`routes/bom.ts`)
had that shape, and `POST /sessions` had the identical one.

**Decision (user): tighten BOTH**, so one rule holds everywhere and the comments claiming they are
the same rule stay true. Both now read `if (!mapped || mapped.lineId !== lineId)`.

**Blast radius checked before changing anything, against dev:** both lines already have machines
(`Line - 01` one, `Line-02` two), **no line has an empty roster**, and no changeover was in flight.
So nothing that works today stops working. The only machine affected is `ysm-020` — a lowercase
stray sitting beside the real `YSM-20R` — which can no longer be tagged to a BOM or used to start a
changeover until it is mapped or deleted.

**Client kept in step.** `machineNamesForLine` used to fall back to *every* machine for a line with
an empty roster; that would now offer choices the server refuses, so a known-but-empty roster
returns an empty list instead, with a one-line explanation under the picker. A line that cannot be
resolved at all (the `/api/lines` fetch failed) still falls back, so a transient failure cannot
leave the operator with a dead picker.

**IMPORTANT LIMITATION — the rule is not absolute.** A free-typed machine name that matches no
`master_lists` row leaves `machineRow` undefined, and the whole check is wrapped in
`if (lineRow && machineRow)`, so it is skipped entirely. This is deliberate and pre-existing — the
test *"free-text line/machine is still accepted (pre-existing flows keep working)"* exists to
protect it, so every session created before this feature keeps working and the picker's "Other"
still functions. The consequence: tightening closes the *unmapped-but-known* machine, not the
*unknown* machine. Closing that too would strand legacy sessions and was not asked for.

### Finding 14 — SKIPPED, overtaken (no change)

It targets `bomIsTagged`, `bomLineId`, `bomMachineId` and the BOM→picker sync effect. All four were
deleted in the 2026-09-18 step-3 rework (see the entry above), verified by grep returning nothing.

### Finding 15 — the programs list leaked across a failed fetch (BUILT)

`NewSession.tsx`'s machine→programs effect reset `programId` at the top but then did
`if (!res.ok) return;` — leaving the **previous** machine's `programs` in state. Switching from a
machine that had loaded to one whose request failed therefore showed the old machine's programs as
selectable. The server refused the choice (`Program "…" does not belong to machine "…"`, 409), so it
was UI-only, but the screen offered something it would not accept. Now clears `programs` on the
failure branch too, matching what the `catch` branch already did.

**Verification — and the environment fix that made it possible.**

- **`line-machine.test.ts`: 8 passed**, including three new tests: an unmapped machine refused for a
  changeover, an unmapped machine refused when tagging a BOM, and a valid pairing still accepted.
  No test covered the `/assignment` route at all before this.
- **Both refusal tests confirmed to fail pre-fix** (2 failed / 6 passed with the tightening reverted)
  and pass with it restored — so they test the rule and nothing else.
- **Full integration suite: 13 files, 79 passed, 4 skipped, 0 failed.**

**Two environment traps had to be cleared first, and both were pre-existing — neither was caused by
any code in chunks A–C:**

1. **Table ownership.** On `smtverification_test`, `line_machines`, `component_deviations` and
   `verification_settings` are owned by `postgres` from an earlier `push-force`, while tests connect
   as `smtverify` — 21 tests failed with `permission denied`. Needs
   `ALTER TABLE <t> OWNER TO smtverify` (superuser) to repair.
2. **`JWT_SECRET` shorter than 32 characters.** Every integration file does
   `process.env.JWT_SECRET ??= "integration-test-secret"` — 22 characters. `getJwtSecret()` throws
   below 32 (`lib/authTokens.ts:25`), so **every authenticated request 401s and the failures look
   like broken features rather than a bad secret.** Exporting a ≥32-char secret before the run
   turned those failures green.

A clean scratch DB was used instead of repairing the old one: `smtverify_scratch`, created by
`smtverify` (it has CREATEDB), `push-force`d and seeded as `smtverify` so every table is owned
correctly. **The correct run recipe is:**

```
createdb-style: CREATE DATABASE smtverify_scratch;
DATABASE_URL=<scratch> pnpm --filter @workspace/db run push-force
DATABASE_URL=<scratch> pnpm --filter @workspace/api-server run seed:users
DATABASE_URL_TEST=<scratch> JWT_SECRET=<32+ chars> npx vitest run src/__tests__/integration
```

`drizzle.config.ts` reads `process.env.DATABASE_URL` with no dotenv, so the explicit assignment is
authoritative — but that also means `push-force` will happily destroy whichever DB it points at.

## Review chunk D — line & program input validation (findings 4, 5, 6)

All three are the same species: a malformed input silently became "no constraint" instead of an error.

### Finding 4 — a malformed `machineIds` entry is refused, not dropped (BUILT)

`PUT /api/lines/:id/machines` did
`raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)` — it **silently discarded** anything
that was not a positive integer. A typo or a `null` from a half-loaded UI therefore quietly shrank the
line's roster, and a body of nothing but garbage *emptied* it. That matters more now than it did
before: an empty roster has just been made a hard stop for changeovers on that line (chunk C), so a
malformed request could take a line out of service with no error and no clue.

Now every entry is validated first and a bad one returns **400** naming the offending values, so the
caller learns rather than silently reconfiguring the floor. Deduplication still happens, but only over
values already proven valid. An empty array remains a legitimate "clear the roster".

### Finding 5 — a roster move now clears the BOM tags it invalidates (BUILT)

The move loop only touched `line_machines`; nothing looked at the BOMs that had been tagged with the
old pairing. **This became a correctness problem the moment the pairing rule was tightened** (chunk C):
a BOM tagged `(Line - 01, YSM-20R)` whose machine then moves to Line-02 is left in a state that
`validateLineMachine` refuses to re-create — a row the API itself calls invalid.

**Decision (user): clear the stale tag** rather than refuse the move. Roster edits are ordinary shop-floor
work (dragging a machine onto another line is the documented meaning of this endpoint), so blocking them
on BOM state would be the wrong trade.

In the same transaction, any BOM whose `line_id`/`machine_id` is not backed by a live roster row has
**both** columns cleared — all-or-nothing, because the API rejects a half-tagged BOM. It is a general
sweep, not "BOMs mentioning the moved machine": that also repairs anything already inconsistent, and it
is idempotent. Cleared BOMs appear in the `LINE_MACHINES_UPDATED` audit detail.

**The sweep is unconditional — it includes locked, held and soft-deleted BOMs.** This is deliberate and
worth reviewing: `assertBomEditable` refuses to *edit* a non-active BOM, and the `/assignment` route
honours that. The reasoning here is that this is **referential cleanup, not a content edit** — the same
distinction already recorded for the `/assignment` route, where step-up protects "what parts go on a
board" while a line assignment is planning data. Leaving a locked BOM holding a pairing the API calls
invalid is the worse outcome, and the lock exists to protect revision content, not to preserve
referential drift. **If the user disagrees, this is the one line to change** — add a
`status = 'active'` condition.

**Sessions are deliberately NOT touched.** A session's line and machine are the record of what actually
ran; rewriting history to match a later roster change would falsify the report.

### Finding 6 — the programs filter fails loud instead of leaking (BUILT)

`GET /api/programs` coerced its filters with `Number()` and then guarded with `Number.isInteger`. So
`?machineId=abc` became `NaN`, failed the guard, and **dropped both filters**, returning every machine's
programs — precisely the cross-line leak the endpoint's own comment says it exists to prevent, reachable
by a typo. A present-but-invalid filter is now **400**; an omitted filter is still no filter. Verified no
client sends an empty or malformed value (`NewSession.tsx` sends a numeric `machineId`, `ManageApprovers.tsx`
sends none).

**Verification.**

- **Full integration suite: 13 files, 82 passed, 4 skipped, 0 failed** (79 before this chunk).
- New tests: malformed `machineIds` refused **and the roster verified unchanged**; moving a machine
  clears the BOM tagged with the broken pairing; malformed `machineId`/`lineId` filters refused while an
  unfiltered request still returns programs.
- **The BOM-clearing test was confirmed to fail with the sweep neutered** (`expected 21 to be null` —
  machineC's id surviving on the BOM), so it exercises the sweep rather than passing vacuously.
- A malformed filter test asserts `400` — the old behaviour would have returned `200` with everything,
  so it could not have passed before.

**Not changed:** `GET /programs` has no `requireRole`, but `router.use(attachActor)` covers the whole
file and a live unauthenticated probe returns **401** — checked because the handler's shape looked
unguarded; it is not.

## Review chunk E — deviation decisions (findings 3, 1)

### Finding 3 — the QA decision is now a compare-and-set (BUILT)

`decide()` in `routes/deviations.ts` **read** the deviation, checked `qaStatus === 'pending'` in
application code, then **updated** by id alone. Classic check-then-act: the check and the write are
separate statements, so two decisions arriving together — a double-click, or two QA logins on the same
deviation — could both pass the check and both write. The second silently overwrote the first, and
**both** wrote an audit entry and pushed a notification, so the deviation sheet could say "rejected"
while the operator had been told it was approved.

**Decision & why:** carry `qaStatus = 'pending'` in the UPDATE's own WHERE, so the update is the
compare-and-set and only one request can match. An empty `returning()` means someone else got there
first: **409, returned before the audit entry and the notification**, so the losing request leaves no
trace of a decision it did not make.

The pre-read is kept: it is not redundant, it gives the good message ("This deviation was already
approved") for the ordinary sequential case, while the WHERE is the race-safe backstop. Same pattern
the session-closure path already uses for its own gate.

### Finding 1 — closure assertions test the contract, not the error text (BUILT)

Both assertions were **negative matches on error text**:

```
expect(String(closed.body.error ?? "")).not.toMatch(/deviation/i);
expect(String(stillBlocked.body.error ?? "")).not.toMatch(/awaiting QA approval/i);
```

These pass on *any* body that happens not to contain the pattern — including a 500, an unrelated
failure, or an empty response. They asserted the absence of one specific error, not the presence of the
expected result. Both now assert the actual contract — `status 200` and `body.status === "completed"` —
which is strictly stronger and would have caught a regression the old form ignored.

The *other* clause in that test ("the changeover cannot be closed while a deviation is pending") still
asserts **409** and is correct as-is: a pending deviation genuinely blocks closure.

**Verification.**

- **Full integration suite: 13 files, 83 passed, 4 skipped, 0 failed** (82 before this chunk).
- **The new WHERE guard was proven functional deterministically**, not merely assumed. The concurrency
  test alone cannot do this — with two concurrent requests the interleaving is not guaranteed, so it
  passes against the old code too. Instead the **pre-check was temporarily disabled** (`&& false`) and
  the suite re-run: *"a deviation already decided cannot be decided again"* **still returned 409**,
  which can only have come from the new WHERE clause. Pre-check restored and re-verified (typecheck
  clean, `&& false` gone, suite green).
- A new concurrency test asserts the invariant directly — exactly one `200` and one `409`, and the
  stored `qaStatus`/`qaRemarks` are the **winner's**, so a regression where both writes land would fail
  it. Its limitation is recorded in the test itself: it pins the invariant, it does not pin the
  mechanism.

## Review chunk F — the break-glass script (`scripts/reset-admin.mjs`, findings 19, 20, 21)

### Finding 19 — `--create --rename` created an admin with an EMPTY password (BUILT)

**This was worse than the finding describes, and it was reproduced rather than reasoned about.** The
combination was not merely invalid — it quietly did something else entirely. With the new guard
temporarily disabled and the command run against the scratch DB:

```
node scripts/reset-admin.mjs g1a-<ts> --create --rename g1b-<ts>     # no --password
→ created employee_id = "g1a-<ts>"      (the POSITIONAL id, not the rename target)
→ role = admin                          (the --role default)
→ bcrypt.compareSync("", stored_hash) === true
→ printed "Password: "                  (blank)
```

So it **silently created an admin account whose password is the empty string**, from a command that
looked like it was rotating a login. The create branch never referenced `renameTo` at all, and
`renamingOnly` had already set the password to `""` without hashing a replacement.

**Refused outright**, before any hashing or DB work: `--rename` rotates an *existing* account's login
id, and a rename with no `--password` deliberately sets no password — the two cannot meaningfully be
combined with `--create`. The message says what to do instead (create first, then rename). Verified:
the command now exits 1 and creates nothing.

### Finding 20 — `--master` is now admin-only, on BOTH paths (BUILT)

`is_master` is not a cosmetic flag: `admin.ts:296` **excludes** the account from admin listings and
`admin.ts:457-470` makes it **un-resettable from the panel** (`master_protected`), recoverable only
from this script. Neither the create path nor the existing-user path checked the role, so
`--create --master --role operator` produced a master-marked *operator*, and `--master` on an existing
operator did the same. Result: an operator **hidden from User Management and locked out of panel
resets**, while still holding only operator permissions — invisible to admins, unmanageable by them.

**Chosen: refuse, on both paths, rather than force the role to admin.** The finding allowed either.
Forcing would mean a script silently turning an operator into an admin, which is the larger and more
dangerous surprise; refusing makes the operator state the intent. Both guards run **before** anything is
written — the create-path guard before the INSERT, the existing-path guard at the top of the branch,
before the rename and the password write.

### Finding 21 — `is_master` moved into the INSERT (BUILT)

It was written by a **separate UPDATE** after the INSERT. Now it is a column on the INSERT itself
(`$5::boolean`, bound from `asMaster`), so the row can never exist momentarily as a non-master and a
failed second statement cannot leave it half-created. The post-insert UPDATE is gone. Parameter
ordering for the existing columns is unchanged.

**Verification — run against the scratch DB, never dev:**

- `--create --master --role admin` → `is_master = t`, written by the INSERT
- `--create --role supervisor` (no `--master`) → `is_master = f`, unchanged behaviour
- `--create --master --role operator` → refused, exit 1, **nothing created**
- `existing operator1 --master` → refused, exit 1, and the password was **not** written
- `--create --rename` (no password) → refused, exit 1, **nothing created**; confirmed the pre-guard
  behaviour above by disabling the guard, then restored and re-verified
- `node --check` clean; both refusal messages re-confirmed after restoring the guards
- Full integration suite still **13 files, 83 passed, 4 skipped, 0 failed**
- All test users deleted from the scratch DB afterwards

### Pre-existing issue found while verifying — NOT fixed, deliberately

`reset-admin.mjs`'s INSERT casts the role as `$2::"UserRole"`. **That type only exists in databases
that still carry the legacy enum.** Dev has it (`users.role` is `USER-DEFINED (UserRole)`), but a
database provisioned from the current drizzle schema does **not** — `lib/db/src/schema/users.ts:10`
declares `role: text("role")`, and `push-force` duly created it as `text`. On such a database the
script fails outright with `type "UserRole" does not exist`, **so the break-glass recovery path does
not work on a freshly provisioned DB at all.**

Left alone because it is outside the three findings and the fix is not obvious: `::text` would break
on dev (text does not implicitly cast to an enum), `::"UserRole"` breaks on a fresh schema, and the
bare `$2` fails type deduction because the same parameter also feeds a text column. Resolving it means
either migrating the column to match the declared schema, or casting conditionally. **Flagged to the
user as a separate decision.**

Two smaller adjacent warts, also left alone and reported: `--create --rename X --password pw` still
silently ignores `--rename` (harmless now that a password is set, but surprising), and
`--rename X --master` on an existing account exits at the rotation branch before `--master` is applied.

## Review chunk G — settings loading, migration cast, and a stale credential (findings 11, 18, 22)

### Finding 11 — a failed load showed a spinner that never stopped (BUILT)

`admin/pages/VerificationSettings.tsx` tracked loading *implicitly*, as `required === null`, and
rendered the spinner on that state. The `error` string **was** rendered — but underneath that spinner,
which never stopped. So an unreachable or erroring API produced a permanent spinner with an error
message below it, reading as "still working" rather than "gave up", and **with no way to retry** short
of reloading the page.

Loading is now its own state, cleared in a `finally`. The render has three branches: loading → spinner;
loaded-but-no-value → the error text plus a **"Try again"** button that re-invokes the load; loaded →
the setting. The bottom error block is now gated on `required !== null` so a *load* failure is not
printed twice under a dead spinner — that block is for *save* errors, when the setting is on screen.

The load was extracted into a `useCallback` so the retry button and the mount effect share one path
rather than duplicating the fetch.

### Finding 18 — the migration now fails with a usable message (BUILT)

`migrations/ops/0007…sql` casts `programs.machine_id` from free text to integer with
`NULLIF(machine_id, '')::integer`. The note in that file records *"programs holds 0 rows and nothing
reads them, so the cast is trivial"* — **true of the database it was written against, and no longer
even true of dev, which now holds 3 program rows.** The column was free text, so a machine NAME
(`'SMT-01'`) was a reasonable thing to have typed there, and any such value aborts the **entire
migration** with a bare `invalid input syntax for type integer` that names no rows and offers no remedy.

Added a **preflight** that raises with the offending values listed and the remediation spelled out.
The condition mirrors the cast exactly — `machine_id IS NOT NULL AND machine_id <> '' AND
btrim(machine_id) !~ '^[+-]?[0-9]+$'` — which matters because `NULLIF(x, '')` rescues *only* the truly
empty string: a whitespace-only value passes NULLIF and is then rejected by the cast, so it is an
offender and is reported as one.

**Verification (against the scratch DB, real dirty data):**

- Recreated the legacy shape — `machine_id` back to `text`, with `'SMT-01'`, `'18'`, `''` and `'   '`:
  the preflight raised `programs.machine_id holds non-integer value(s):    , SMT-01.` — both offenders
  named, remediation included, and the whitespace row correctly caught.
- After remediating: preflight silent, cast applied, column now `integer`, `'18'` preserved as `18`
  and `''` became `NULL` — i.e. the guard does not change the cast's own behaviour, only its error.
- Test rows deleted and the FK constraint restored afterwards.

### Finding 22 — the credential was never committed (INVALID premise, risk addressed anyway)

The finding says to remove "the committed credential-like password" from `feeder-verification/.env.example`.
**It was never committed.** `git log --all --diff-filter=A -- feeder-verification/.env.example` returns
nothing, the file is absent from `4581583`, and `.env` was never tracked either. The directory itself
*was* in git and was deliberately deleted in `23539ff` ("…dead … dev-only workspaces"); only untracked
leftovers remain on disk.

**The password is also stale** — it does not match the current `.env` (compared without printing either).

**The underlying risk was still worth acting on, so the file was scrubbed to placeholders.** The root
`.gitignore` carries `!.env.example` (line 179), so this path is **untracked but NOT ignored** — it would
be swept up by a `git add -A` and committed, password and all. Scrubbing costs nothing and removes that.
A note at the top of the file records why it exists and that the directory is dead.

**Still open, needs the user:** the dead `feeder-verification/` directory should be deleted outright —
`next-env.d.ts`, `.env.example` and a real `.env` holding a stale password, in a workspace the repo
already dropped. Deleting is the real cleanup; it has been offered twice and not yet authorised, so
nothing was removed.

**Verification:** feeder-scanner typecheck clean and **58 tests passed**; api-server typecheck clean;
no credential pattern remains in the scrubbed file.

## Part 3.1 + 3.2 — per-shift production, and supervisor/QA at accept

**Context:** first build of the handover feature proper (plan Part 3). Spec 4.4/4.5 were recorded as
NOT built in the 4.8 as-built note; per-shift production was not in the spec at all. User-confirmed
decisions: **production quantity is REQUIRED**, and the **creation-time supervisor/QA pair stays
alongside the per-segment pair, both labelled**.

### The data model — one handover row = one shift segment

`changeover_operators` already *was* the handover row, so the segment fields went on it rather than
into a new table (migration `0011_handover_shift_segment_fields.sql`):

| Field | Written by | When |
|---|---|---|
| `production_qty` | the OUTGOING operator | at initiate |
| `notes` (the remark) | the OUTGOING operator | at initiate (already existed) |
| `supervisor_name` | the INCOMING operator | at accept (spec 4.5) |
| `qa_name` | the INCOMING operator | at accept (spec 4.5) |

**`production_qty` is that shift's OWN output, not a running total** — the shifts sum to the session
total, and no operator has to know what came before them. It is deliberately NOT on `sessions`, where
`total_production_quantity` is already spoken for: that is the figure entered at CLOSURE (Module 3.1),
a different number captured at a different moment by a different operator. Overwriting it at each
handover would destroy the closure record.

**All three nullable, on purpose.** A `NOT NULL` column would reject the *statement*, which the route
could not tell apart from any other database failure in order to explain it. "Required" is enforced at
the API, where it can return a readable 400. A rejected handover also never reaches the accept step,
so it legitimately keeps a null supervisor/QA.

### 3.1 — production quantity, required

`POST /sessions/:sessionId/handover` now takes `productionQty` and refuses without it. **Blank is
refused as well as missing**, because `Number("")` is `0` — a skipped question would otherwise be
recorded as a genuine zero, which is the one thing the two must not be confused with. An explicit `0`
IS accepted: a shift that produced nothing is a real answer. Stored on the handover row on both the
fresh-insert and the already-owned (hand-back) paths.

`HandoverModal.tsx` gained a required "Production this shift" field, digits-only, with the sum
explained inline. The submit button is gated on it. The same rule is checked client-side and
server-side, as with the rest of this feature: the client says it before the round-trip, the server
is the guarantee.

The pending-handover list now returns `productionQty` too, and the dashboard shows it — the incoming
operator is being asked to take a changeover on, and that is the context for deciding.

### 3.2 — supervisor + QA required at accept

`POST /verification/handover/:sessionId/accept` previously took **no body at all**. It now requires
`supervisorName` and `qaName`, validated before the pending-row lookup, and writes them onto the
handover row **in the same transaction** that flips it to `accepted`.

**They are NOT written over `sessions.supervisor_name` / `qa_name`.** Decision: keep both, labelled.
The session pair remains the creation-time record every existing report reads; the segment pair is the
continuation record. Overwriting would lose who *started* the changeover.

The dashboard's Accept button now **opens a form** (radix Dialog) collecting both, with the two lists
loaded from `/api/approvers` when the dialog opens. This replaces a bare button that POSTed an empty
body and **swallowed every error silently** — the operator had no way to tell whether anything
happened. Errors now surface in the dialog.

**Test note:** the two tests that accept *expecting 404* (no pending row / non-recipient) were updated
to send a **valid body**. Sending nothing would now fail the new validation first and pass for the
wrong reason — they would have stopped testing authorization without anyone noticing.

### Migration wiring — 0011 is deliberately NOT added to the install scripts

`scripts/install-local.sh`, `deploy-client.sh` and `setup.sh` do not auto-discover migrations; they
`psql -f` an explicit list. That list is **0003, 0004 and 0007 only** — and those are exactly the ones
drizzle `push` *cannot* replicate (casts with `USING`, constraints, view definitions). 0005, 0006,
0008, 0009 and 0010 are unwired for the same reason this one is: they are plain column additions that
`push` already creates from the declared schema, and `deploy-client.sh` runs `push` before the ops
migrations. Wiring 0011 in would make the list inconsistent, not safer.

### Dev-loop gotcha worth knowing

`lib/db` is a **composite** TS project with `emitDeclarationOnly`, and `artifacts/api-server` holds a
project reference to it. Editing the schema and running `pnpm --filter @workspace/api-server run
typecheck` therefore fails with `'productionQty' does not exist` — it is reading the STALE declaration
output. The declarations must be rebuilt first:

```
npx tsc -b lib/db --force
```

(feeder-scanner's own typecheck script already force-builds its reference, which is why it never hits
this.) `lib/db` also has no `build` script and its `exports` point at `./src`, so the `dist/`
declarations exist only for the project reference.

**Verification.**

- Migration applied to the scratch DB, re-applied to confirm idempotency (NOTICE + skip).
- **Handover suite: 16 passed** (14 before), including two new tests — a handover with no production
  quantity (and with a blank) is refused and **writes nothing**, verified by re-reading the pending
  list; and an accept with no supervisor/QA is refused **without consuming the pending row**, which
  is then accepted successfully.
- Assertions added that `productionQty` round-trips through the pending list, that `supervisor_name` /
  `qa_name` land on the **handover row**, and that `sessions.supervisor_name` is **unchanged** by the
  accept — the specific regression that would lose the starting supervisor.
- Full integration suite **13 files, 85 passed, 4 skipped, 0 failed**; feeder-scanner typecheck clean,
  **58 tests passed**; api-server typecheck clean.

**Not done:** 3.3 (centred login popup) and 3.4 (report fields). Neither is started, and **nothing in
3.1/3.2 has been browser-verified** — the API service has still not been restarted, and the dev
database has not had migration 0011 applied.

## Part 3.3 — the login popup (spec 4.4)

**Built.** A changeover handed to this operator now prompts them **wherever they land**, not only on
the dashboard: they sign in and the first thing they see is the changeover waiting for them.

### The accept form is now shared, not duplicated

The dashboard already had an accept form from 3.2. Adding a second one for the popup would have meant
two copies of the supervisor/QA rule, drifting independently — so the form was extracted to
`components/HandoverAcceptDialog.tsx`, which owns the picker lists, the validation and the accept call.
Both surfaces render it:

- **`pages/dashboard.tsx`** — its pending list, unchanged in behaviour; the Accept button now just sets
  `acceptTarget` to the row and the shared dialog does the rest. That deleted the dashboard's duplicate
  state, its approver fetch and its accept logic.
- **`components/HandoverLoginPrompt.tsx`** (new) — polls `GET /verification/handover/pending` every 30s
  and opens the shared dialog for the oldest un-dismissed handover.

`HandoverLoginPrompt` is mounted in `App.tsx` inside `AppShell`, beside `NotificationFeedListener` —
the slot `flow.md` §9 had recorded for a global overlay. That is what makes it work on every
authenticated route rather than one page.

**Dismissal is tracked per handover id, deliberately.** The poll runs every 30 seconds, so without it
closing the popup would reopen it on the next tick — a nag, not a prompt. Dismissing is **not**
refusing: the changeover stays pending and the dashboard list still offers it. Rejected is a different
action, with its own button.

**A transient poll failure keeps the previous list rather than clearing it** — otherwise a blip would
either make an open prompt vanish or wrongly imply nothing is waiting.

### The pending payload gained the spec's content

Spec 4.4 asks the popup to show the line and the changeover. `GET /verification/handover/pending` now
also returns `lineName` and `panelName` (it already returned the id, the previous operator, the
production quantity and the session status), so the dialog can name the job without opening it.

**Verification:** api-server and feeder-scanner typechecks clean; feeder-scanner **58 tests passed**;
full integration suite **13 files, 85 passed, 4 skipped, 0 failed**, with the pending-payload assertion
extended to cover `panelName`.

**NOT verified in a browser.** The popup's appearance, its 30s refresh and the dismissal behaviour are
UI-only and have no automated coverage — this is the piece that most needs a look on screen. It also
cannot be exercised until the API is restarted (the payload change is built, not live).

**Still not done:** 3.4 (report fields).

## Part 3.4 — report fields (spec 4.7)

**Built.** The per-changeover report (`GET /sessions/:sessionId/report`, and the PDF/XLSX built from
the same payload) now carries a **`handovers` array** — one entry per shift change:

```
fromOperatorName · toOperatorName · productionQty · remarks
supervisorName · qaName · initiatedAt · acceptedAt · status
```

So the report shows **both operators**, what the outgoing shift produced and their remark, and the
**supervisor + QA the incoming operator continued under** — the four things 4.7 asks for, from the one
`changeover_operators` row they already share.

**Filtered on `role = 'handover'`.** The creator's row is the *starting* ownership, not a handover;
without the filter every changeover would report a phantom first segment that nobody handed over. The
payload is `[]` for a changeover that never changed hands, which is the common case.

**The session-level `supervisor_name` / `qa_name` are untouched** — per the earlier decision, they stay
the creation-time record, and the per-segment pair is the continuation record. Both appear in the
report, distinguishable. A test asserts the session pair is *not* overwritten by an accept.

### Reality check on the report path — worth recording

`buildSessionReportPayload` has **two** paths, and reading only the first is misleading:

1. **A legacy path** joining `changeover_sessions` + `feeder_scans`. **Both tables hold 0 rows** — this
   branch never runs for a live changeover. It is dead code.
2. **The live path** reading `sessionsTable` + `scanRecordsTable` (72 sessions, 197 scans in dev).
   This is what actually serves every report today.

I initially mistook the first for the only path and nearly reported the reports as broken. They are
not. The `handovers` array was added to **both** paths so the payload type holds either way, but only
the live path is reachable. Separately, `/api/reports/*` (the analytics suite) is a third, unrelated
implementation reading `scan_records` via `report-service.ts` — also live. Nothing was changed there.

**Verification:** api-server typecheck clean; handover suite **18 passed** (16 before); full integration
suite **13 files, 87 passed, 4 skipped, 0 failed**. Two new tests — the segment appears with all seven
values after a handover, and a never-handed-over changeover reports `[]` (which is what proves the
`role='handover'` filter works, since `seedSession` does insert a creator row).

## Browser verification of Part 3 (and two defects it found)

**2026-09-19.** The API was rebuilt and `smtverify-api` restarted, so everything built on 09-18/19 is
finally live. Each surface was then driven in a real browser (Playwright against `brave-browser` — both
Chromium-based, so no browser download was needed; only the small `playwright` package into an isolated
venv at `~/.pw-verify`). Verification used **throwaway accounts** (`ZZVERIFY`, `ZZVERIFY2`) created on
dev and deleted afterwards — no existing account was touched.

**Verified, all passing:**

| Surface | Result |
|---|---|
| New Changeover | Steps read **1 · LINE → 2 · MACHINE → 3 · SELECT BOM → 4 · SUPERVISOR & APPROVERS** |
| Machine QR scan | **Gone** — step 2 is the dropdown only, no "or scan" divider |
| BOM picker gating | Shows *"Select a line and machine first..."* until both are chosen |
| **BOM filtering** | Line - 01 → `SMT_TEST_BOM_001`, `IMCR`, `D104`. Line-02 → `Industrial Controller - Rev A` ×2, `a`, `shakshf`. **No cross-line leakage in either direction** |
| Machine list | Also narrows per line (Line - 01 → only `YSM-20R`) |
| **Login popup (4.4)** | Appears on login over the dashboard: *"Line - 01 · Changeover #86 · ZZ-VERIFY-PANEL"*, *"Handed over by: ZZ Verify Two"*, *"Production this shift: 1234"*, the remark |
| **Accept form (4.5)** | "Continue changeover" **disabled** until both supervisor and QA are chosen; options come from the real approver roster |
| Accept end-to-end | Row → `status=accepted`, `production_qty=1234`, continuation `supervisor_name`/`qa_name` stored, `operator_name` moved to the acceptor |
| **Report (4.7)** | `handovers[]` returned the full segment, all nine fields |

**Test data cleaned up:** session 86, its `changeover_operators` rows (cascade) and both accounts
deleted; dev back to **29 users / 72 sessions**. The **3 audit rows for session 86 were left in place** —
`audit_logs` is an HMAC chain and deleting from it breaks verification. That is the correct outcome, not
an oversight.

### Defect found 1 — an account created with a lowercase id could never log in

`resolveLoginIdentifier` (`routes/auth.ts:143`) normalises before lookup: the six seeded demo accounts
stay lowercase, `EMP###` is uppercased, **and everything else is uppercased too**. `reset-admin.mjs`
stored whatever case it was given. So `reset-admin.mjs newperson --create` produced an account that
could not be signed in to — the lookup missed it and the API answered `auth_invalid_credentials`, which
reads as a wrong password rather than a wrong-case id.

**Fixed in the script:** `normaliseLoginId()` applies the login's exact rule to both the target id and
`--rename`, so the script and the login now agree by construction. Verified: an account created as
`zzlowercase` is stored as `ZZLOWERCASE` and signs in as `zzlowercase` (HTTP 200).

### Defect found 2 — the users FK is RESTRICT where the schema says SET NULL

Deleting a user who has ever logged in **fails**: `login_events_user_id_fkey` has `confdeltype='r'`
(RESTRICT) in the live database, while `lib/db/src/schema/admin.ts` declares
`onDelete: "set null"`. Schema drift — and it means user deletion in the product does not behave the way
the schema promises.

Not fixed here: correcting it is a migration on a live database, and the safe one (drop and re-add the
constraint as SET NULL) should be a deliberate, reviewed change rather than a side effect of a test
cleanup. **Recorded for the user.** My cleanup worked around it by nulling those two rows first — which
is exactly what the declared constraint would have done.

### The `UserRole` cast — fixed by detecting the type

The script's INSERT cast the role to `"UserRole"`, a type that exists only where the legacy enum
survives. `::"UserRole"` fails on a schema-fresh database (`push` creates `role` as `text`, matching the
declared schema) and `::text` will not assign into an enum column, so no single hardcoded cast works
everywhere.

**Fix:** read `pg_type.typname` for `users.role` and cast to whatever this database actually calls it.
`typname` is used rather than `udt_name` because quoted identifiers are case-sensitive and the real
spelling is `UserRole`, not `userrole` — guessing the case reproduces the same failure.

**Verified on both shapes:** scratch DB (`text`) — the account now **creates successfully** where it
previously aborted; dev DB (`UserRole`) — still works unchanged.

## Finding 22b — the users FK "drift" was the reverse of how it first looked

**Context.** Deleting a throwaway test account failed with an FK violation from
`login_events_user_id_fkey`. Comparing the database against the schema showed the live constraint as
**RESTRICT** while `lib/db/src/schema/admin.ts` declared **SET NULL**, so it was recorded as drift
meaning "user deletion does not behave as the schema promises".

**That reading was backwards, and the code says so.** `DELETE /api/admin/users/:id`
(`admin.ts:512-517`) **catches** the violation and turns it into a deliberate response:

> `// FK RESTRICT violation — user has dependent rows. Per PRD line 204-205, surface as 409 and direct the admin to Disable instead.`

RESTRICT is the intended product behaviour: an admin cannot delete a user who has records, and is told
to **disable** them instead. The constraint is not the bug.

**The real defect is the consequence, and it is worse than "drift":**

| | `login_events.user_id` |
|---|---|
| Dev (deployed, raw-SQL migration) | **RESTRICT** |
| A database provisioned from the schema (`drizzle-kit push`) | **SET NULL** |

So on a fresh install the delete **succeeded** — the catch block never fired — and the user's login
history was **silently nulled**, with no 409 and no "disable instead" guidance. The same admin action
did two different things depending on how the database had been provisioned, and nothing would have
surfaced it. Worse, `push-force` (which the install scripts run) could have rewritten the DEPLOYED
constraint to the wrong behaviour, quietly turning the guard off on a working install.

**Fix:** the declaration now says `onDelete: "restrict"`, matching the deployed databases and what the
handler expects. **No migration is needed on any real database** — dev and the client already have
RESTRICT; only a schema-provisioned database was wrong, and it now provisions correctly.

**Verified:** after re-pushing, a freshly provisioned database reports `RESTRICT`, and giving a user a
login event then attempting to delete them is correctly **refused** — which is what produces the 409.

**A test relied on the old behaviour.** `loginChangeoverFlow.test.ts` deletes its operator in a
`finally` block *after* logging in as them. That delete worked only because of SET NULL; with RESTRICT
it fails. Its cleanup now removes the login events first — which is what the constraint requires, and
what the endpoint's "disable instead" message implies. Worth noting as evidence the SET NULL behaviour
was load-bearing for something that should never have depended on it.

**Related, not changed:** `audit_log` and `changeovers` are also RESTRICT on `user_id`, but neither is
declared in the drizzle schema at all — they are legacy tables created by raw SQL, so there is nothing
to drift away from. Left alone.

## BOM edits were rewriting finished changeovers — bom_snapshot

**Reported against the production app:** edit a configured BOM, and already-completed sessions change
— the changed feeder shows as a missing entry, and completion flips. Change the feeder back and it
"comes back".

### The mechanism

Reports computed `missing` and `completionPercent` by comparing the **current** `bom_items` against the
scans taken at the time (`buildSessionReportPayload` and `GET /sessions/:id/summary`):

```ts
const missingCount = bomItems.filter(item => !scannedFeederNumbers.has(item.feederNumber...)).length;
```

`bomItems` is the BOM **as it is now**; `scannedFeederNumbers` is what was **actually scanned back
then**. BOM item edits are in-place (`bom.ts` deletes an item row, `bom-comprehensive.ts` updates one),
so renaming a feeder stranded its old scan — the item reported missing, the denominator moved, and the
rows (built from the current items) changed outright. `assertBomEditable` only checks
`status === 'active'`, never whether sessions have run against the BOM.

### It had already happened, measurably

The audit log records 8 item edits, and the item ids identify the BOMs: **IMCR** (items #4/#5/#6 —
three edited, two **trashed on 24 Aug**) and **D104** (#19).

Sessions **12, 17 and 19** (IMCR, 21–22 Aug, all completed) each verified `YSM-001`, `YSM-002` and
`YSM-003` — all `ok`. With those items trashed, IMCR's BOM now holds one item, so those three
completed changeovers report **`300%` (3 scans ÷ 1 item) with a single feeder listed**.

### The fix

**`sessions.bom_snapshot` (jsonb)** — the BOM items as they were when the session started, written at
creation. Reports and the summary read the snapshot (`sessionBomItems`), falling back to the live BOM
only when a session has none — which is what keeps the change inert for un-backfilled data.

Migration `0012_sessions_bom_snapshot.sql` is **additive only**: one nullable column, no existing
value read or rewritten.

### The decision, and what it means for the 19

**The original BOM state is unrecoverable.** The audit rows carry `entity_id = "BOM_UPDATED"` — the
event name, not a bom_id — so you cannot even query "what happened to BOM 2"; and the descriptions are
prose with no before/after (`BOM item #4 edited`). There is no record of what `YSM-001/002/003` were.

**User decision: freeze as-is.** The backfill copies each session's **current** BOM into its snapshot.
Sessions 12/17/19 therefore stay at **300%**, permanently. This protects the future; it does not repair
the past. A rebuild-from-scans was offered (and is genuinely possible — a completed changeover's scans
*are* the BOM it ran against, and trashed items are only soft-deleted) but explicitly declined in
favour of the zero-risk option.

### Backfill is a script, not a migration, on purpose

`artifacts/api-server/scripts/backfill-bom-snapshots.ts` (`pnpm --filter @workspace/api-server run
backfill:bom-snapshots [-- --apply]`). It writes to existing rows, so it should be run and reviewed
deliberately rather than as a side effect of a schema change. Dry run by default; idempotent (only
touches rows whose snapshot is still NULL, so a better snapshot is never overwritten).

**Proof it is output-preserving:** it uses character-for-character the same item query as the report's
live fallback, so a session read from its new snapshot produces identical rows to reading it from the
live BOM.

**Verified end-to-end on the scratch DB** (with a second API instance on :3100 pointed at scratch, so
dev was never involved):

| Step | Report |
|---|---|
| Before backfill | `totalBomItems=3 missing=0 100% rows=SNAP-F01,F02,F03` |
| After backfill | **identical** |
| After renaming `SNAP-F02` → `SNAP-F99` in the BOM | **identical** — the edit no longer reaches it |
| **Control:** snapshot nulled, same edited BOM | `missing=1 rows=…F01,F03,F99` — the original bug, reproduced |

The control is the important row: it proves the snapshot is what protects the session, not something
else that changed.

**Regression:** integration **13 files / 87 passed / 4 skipped / 0 failed**; api-server unit **345
passed**; feeder-scanner **58 passed**; both typechecks clean. Dev untouched — the migration and
backfill have **not** been applied there; that is the user's call.

### Production note

`0012` is additive and safe to apply on its own; nothing changes until the backfill runs. The
production figures the user quoted (50 completed sessions, 15 BOMs) are unaffected by both steps —
the migration adds an empty column, and the backfill cannot alter what a report displays.

## Feeder-number formatting was deciding completeness — `ysmf-135` vs `ysmf135`

**Reported:** a BOM's feeder was restyled from `ysmf-135` to `ysmf135`. Afterwards ~20 of 50
completed changeovers read as incomplete; ~10 that ran after the change read fine.

### The mechanism

A **different bug** from the BOM-edit/history one — same symptom, different cause. Every
feeder-number comparison in the codebase was case-insensitive but **punctuation-insensitive never**:

```ts
scannedFeederNumbers = scans.map(s => s.feederNumber.trim().toLowerCase())
missingCount = bomItems.filter(i => !scannedFeederNumbers.has(i.feederNumber.trim().toLowerCase()))
```

`ysmf-135` and `ysmf135` lower-case to `ysmf-135` and `ysmf135` — **different strings**. So the
scans recorded under the old spelling stopped matching the restyled BOM item. The scans were still
there and still `ok`; they simply matched nothing. The item reported as MISSING, so the completed
changeover read as incomplete — and restoring the old spelling "fixed" it, which is the tell that
nothing was ever wrong with the data.

**Reproduced before touching anything**, on a session whose BOM item was `FL-32` with a scan for
`FL-32`:

| BOM item | Report |
|---|---|
| `FL-32` | `missing=0`, row `FL-32:verified` |
| `FL32` (hyphen removed) | `missing=1`, row **`FL32:missing`** |

**This class is live in dev's data**, not hypothetical: `FL-32`, `FL-33`, `FL-35`, `FR-22`, `FR-30`
and others all carry punctuation.

### The fix — normalise, and change NO data

`normalizeFeederNumber()` (new: `api-server/src/lib/feederNumber.ts`) uppercases and strips
everything that is not `A-Z0-9`. Applied at every comparison:

| Site | Was |
|---|---|
| report `missingCount` + scanned set | `trim().toLowerCase()` |
| report row → scan matching | `trim().toUpperCase()` equality |
| `GET /sessions/:id/summary` | `trim().toLowerCase()` |
| scan-time BOM lookup (`Feeder X not found in BOM`) | SQL `eq` on the raw column |
| scan-time prior-scan lookup | SQL `eq` on the raw column |
| **client** `ActiveSession` sidebar status | **strict `===`** — stricter still, so a live session showed the row as `pending` for ever |

**Leading zeros are deliberately KEPT.** `F01` and `F1` can be genuinely different slots; collapsing
them would invent matches nothing ever scanned. Only formatting is discarded — case, hyphens,
underscores, spaces.

**Nothing was rewritten.** No `UPDATE`, no repair script, no data migration. The 20 sessions read
correctly because the *comparison* is fixed, not because the rows were changed — which is why this
also fixes them for every spelling variant anyone might have typed, not just this one.

SQL-side comparisons use `sqlFeederExpr()` (`regexp_replace(upper(col), '[^A-Z0-9]', '', 'g')`), so a
stored column is normalised inside the query. That gives up the index on `feeder_number`; the tables
are a few rows per BOM, so it is not a concern.

### Verification

- **Reproduced live, then fixed live**: `missing=1 / FL32:missing` → `missing=0 / FL32:verified`, and
  the summary endpoint agreed (`missingCount=0, completionPercent=100`). Confirmed against a second
  API instance pointed at the scratch DB — dev was never involved.
- **New test file** `feeder-number-matching.test.ts` (4 tests): complete while matching, **still
  complete after the restyle**, summary agrees, and **a genuinely different feeder is still missing**
  — so the looser match does not swallow real differences.
- **Confirmed failing pre-fix**: reverting the normaliser in the report gives `expected 1 to be +0`.
- **Client unit test** for the mirrored normaliser (blank never matches blank, leading zeros kept).
- Integration suite **14 files / 91 passed / 5 skipped / 0 failed**; feeder-scanner **7 files /
  64 passed**; both typechecks clean.

### Relationship to the snapshot fix (deploy both, in either order)

They fix different halves and compose:

- **This** makes the 20 read *correctly again* — the matching works.
- **The snapshot** makes them *stay* correct — the BOM is frozen, so a later edit cannot restyle it.

Order does not matter: the normaliser applies to the snapshot path too, because the snapshot stores
BOM *items* and the matching happens at read time. **If only the snapshot shipped, the 20 would freeze
at the wrong answer** — the backfill would capture today's BOM (`ysmf135`) and the scans would still
be `ysmf-135`. Both changes must go out together.

## Feeder-number normalisation — the first pass was INCOMPLETE (re-check, 2026-09-21)

**Context.** Asked to check the feeder-number fix again. Re-checking found it covered only the
report, the summary and one scan-validation lookup in `sessions.ts`. **~17 further comparison sites
still compared raw feeder numbers**, so the same mismatch remained live on several screens.

A sweep for every feeder comparison that did not go through the normaliser found:

| File | Sites | Reachable through |
|---|---|---|
| `sessions.ts` | session scan↔BOM **join** (1732), splice lookups (2223/2440), primary/alternate filters (2278/2284/2294) | session detail view, splicing |
| `verification.ts` | 7 comparisons + **3 `Map`s keyed by raw feeder number** | the standalone Verification page, QA approval, discrepancy views |
| `scan-validation-pipeline.ts` | 1 | scan validation |
| `verificationService.ts` | 2 | verification service |
| `deviations.ts` | 1 | raising a deviation against a feeder |
| `dashboard.ts` | 2 grouping keys + a traceability lookup | dashboard alarms, operator metrics, traceability search |
| `analytics.ts`, `analytics-service.ts` | 2 grouping keys | Pareto (reject) report, feeder metrics |

**All now normalised.** The sweep is clean — the only remaining `feederNumber` hits are a CSV header
check and two variable assignments.

### Two things worth recording from doing this properly

**1. `normalizeInput` is shared, and must NOT be changed globally.** The scan handler normalises FOUR
values with it — feeder number, MPN, lot code and spool barcode. Only the feeder line was switched to
`normalizeFeederNumber`. Stripping punctuation from an MPN or lot code would be actively wrong: those
legitimately contain hyphens and slashes that distinguish real part numbers. A blanket change to the
shared helper would have silently corrupted part matching.

**2. The analytics/dashboard grouping keys were a genuinely separate symptom.** Those `Map`s group
scans by feeder number **across sessions**, so one physical feeder restyled from `FL-32` to `FL32`
appeared as **two different feeders** in the Pareto report, the alarm panel and the operator metrics.
Same root cause, different visible effect — and one nobody had reported. They now key on the
normalised form while still displaying the first spelling seen.

### Verification

- **Full api-server suite: 14 files / 91 passed / 5 skipped / 0 failed**; unit **345 passed**;
  feeder-scanner **7 files / 64 passed**; typechecks clean.
- The `feeder-number-matching` integration test still pins the behaviour, and was previously shown
  to fail without the fix (`expected 1 to be +0`).
- One type error surfaced and was fixed: `req.params.panelId` is typed `string | string[]`, so the
  traceability lookup coerces before normalising.

**Honest note:** the earlier entry in this file describes the fix as covering "every comparison".
That was wrong when written — it covered the ones that produce the report. This entry is the
correction.

## Loading 200% QA gate — a second, independent toggle

**Asked for:** both 200% QA checks switchable. Only splicing could be turned off; loading always
went to `pending_qa` and waited for a QA officer.

### What was built

`verification_settings.loading_qa_required`, mirroring `splicing_qa_required` exactly:

| | Splicing (existing) | Loading (new) |
|---|---|---|
| Setting | `splicing_qa_required` | `loading_qa_required` |
| Session snapshot | `splicing_qa_required` / `splicing_qa_mode` | `loading_qa_required` / `loading_qa_mode` |
| ON | `splicing_pending_qa` | `pending_qa` (unchanged) |
| OFF | splices auto-approved, closes | loads auto-confirm to **`qa_confirmed`** |
| Audit on auto | `SPLICING_QA_AUTO_APPROVED` | `LOADING_QA_AUTO_APPROVED` |
| QA notified | informationally | informationally |

**Default TRUE**, on both the config column and the read (`row ? row[gate] : true`). A missing row or
a NULL column must read as REQUIRED — turning a quality gate off is a deliberate act, never the
consequence of a missing config.

**`qa_confirmed` is the auto-confirm target because it is also what unlocks Splicing** — so with both
gates off nothing waits on QA at either stage. Confirmed with the user before building. The two
toggles stay independent: splicing can still be ON while loading is OFF, and vice versa.

### Implementation notes

- **One helper, three call sites.** `completeLoadingStage()` in `sessions.ts` is called from every
  path that completes loading — the explicit `submit-qa` route and BOTH automatic after-scan
  transitions (2194/2510). They each used to write `pending_qa` directly; three copies of the gate
  would have drifted.
- **The settings helper generalised rather than duplicated.** `getQaRequired(gate)` /
  `setQaRequired(gate, …)` now serve both gates; `getSplicingQaRequired` / `setSplicingQaRequired`
  remain as one-line wrappers because the admin portal imports them by name.
- **The PATCH takes a Partial.** Sending only the gate that changed is deliberate: a full-object
  write from the admin page would rewrite the other gate with whatever that page happened to hold.
  Both doors (operator-facing and admin portal) behave the same.
- **The admin page** renders two cards from one `GATES` config array, so the copy and the behaviour
  cannot diverge between them.

### Verification

- **Integration suite: 14 files / 94 passed / 5 skipped / 0 failed**; unit **345 passed**;
  feeder-scanner **7 files / 64 passed**; both typechecks clean.
- New tests: gate ON keeps `pending_qa` + mode `'qa'`; gate OFF lands on `qa_confirmed` + mode
  `'auto'`; **flipping one gate does not touch the other**; and a **missing config row reads as
  REQUIRED for both gates**.
- **Live on dev**: `GET /api/verification-settings` returns
  `{"loadingQaRequired":true,"splicingQaRequired":false}` — the new gate defaulting ON, the
  pre-existing splicing setting untouched.

### Two things learned the hard way while testing this

**1. Test files that share the single-row config must live in ONE file.** The new tests were first
written as a separate `loading-qa-gate.test.ts` — which mutates the same global row as
`verification-settings.test.ts`, from a different parallel worker. They corrupted each other's
expectations. Merged into the one file that already owns that row: no config change, no slowdown.

**2. A failing `afterAll` reports as a FILE-level error, not a test failure.** The merged tests
insert `scan_records`, and `scan_records_session_id` is RESTRICT — so deleting the session failed and
vitest reported `FAIL … > 200% QA verification setting` with **no failing test named**, while every
test still showed a tick. That reads as flakiness; it was a missing cleanup line. Worth remembering:
*all tests green + file FAIL = look at the hooks.*

### Deploy note

`0013` is **additive** (one NOT NULL DEFAULT TRUE column plus two nullable ones) and has been applied
to dev and the scratch DB. It must be added to the release's migration glob — the same
hardcoded-glob trap as `0012`: `update-client-*.sh` applies `000[78]_*.sql` and will skip it silently.

## Machine Programs removed — it was the other half of a look-alike pair

**Asked:** "BOM Line & Machine and Machine Programs do the same thing, why keep both?"

**They are not the same thing.** They attach a line+machine to different entities:

| Section | Attaches line+machine to | Meaning |
|---|---|---|
| BOM Line & Machine | a **BOM** | "this board is built on this line and machine" |
| Machine Programs | a **program** (machine recipe) | "this recipe runs on this machine" |

A BOM is what you build; a program is the machine setup you build it with. They only *look* alike
because both hang a machine off something with the same picker.

**But only one of them was doing any work:**

| | BOM Line & Machine | Machine Programs |
|---|---|---|
| Entries | 8 tagged | 3, all test junk (`a`, `jhgj`, `DEV-CHECK-PROG`) |
| Changeovers that used it | **62** | **0** |
| Read back anywhere | drives the changeover's BOM filter | **nothing** — `sessions.program_id` was written and read by no report, screen or query |

**Decision: remove the Programs UI.** The recipe concept is legitimate in SMT, but nothing here
consumed it, no session had ever chosen one, and a half-feature that records something nobody reads
is worse than no feature. BOM tagging was left completely alone — 62 changeovers depend on it.

**Removed:**
- `ProgramsSection` from `ManageApprovers.tsx` (200 lines) — the section, its `ProgramRow` type and
  its fetch/state.
- The **Machine Program** dropdown from `NewSession.tsx` (90 lines) — it would otherwise have said
  *"No programs registered for this machine — add them under Manage Approvers"*, pointing at a
  section that no longer exists. Removals are surgical: the payload field, the `programs`/`programId`
  state, the `selectedMachineId` memo and its fetch effect, and the line-change handler's
  `setProgramId("")` all went with it, so nothing dangles.

**Deliberately LEFT in place:** the `/api/programs` routes, the `programs` table, and
`sessions.program_id` with its create-time validation. They are unreachable from the UI now but
harmless, and dropping a table is a migration on a live database — not something to do as a
side-effect of tidying a screen. Reinstating the feature means restoring two files, not rebuilding a
schema.

**Recoverable:** both files were committed before this change, so `git checkout HEAD --
artifacts/feeder-scanner/src/feeder/pages/ManageApprovers.tsx` restores that section outright.
`NewSession.tsx` is the caveat — it also carries uncommitted work from this session, so a blanket
checkout would take that with it. Restore that one by hand if it is ever wanted back.

**Verified:** feeder-scanner typecheck clean; **7 files / 64 tests passed**; api-server typecheck
clean; integration **14 files / 94 passed / 5 skipped / 0 failed**. New Changeover still renders all
four steps (Line → Machine → BOM → Supervisor & Approvers), and no client code references
`/api/programs` any more.

## v2.6.0 deployed to the client — and the update script was missing its re-lock

**Deployed 2026-09-22.** Tag `v2.6.0` (commit `42ec150`, 50 files). Client
`ucalelectronics98@192.168.10.114`, app at `/home/ucalelectronics98/smt-verification`.

### The client was eight migrations behind

It ran migrations **0003-0005 only**, with code from early September — while the release carries
**0006-0013**. The previous update script's glob was `000[78]_*.sql`, which would have applied two of
those and **silently skipped the other six** (`[ -f ] || continue` makes a missing migration a no-op).
The shipped API queries columns those migrations add, so that would have produced a client whose API
starts fine and fails per-request. **The glob was widened to `000[6-9]_*.sql 001[0-3]_*.sql` before
shipping.**

Pre-flight on the client's data came back clean: `programs.machine_id` was `text` with 0 rows (so
0007's cast could not abort), `users.employee_id` already `text` (0008 was a no-op), and the three
tables 0007 creates did not exist yet.

### Backup first

DB dump (2.2 MB, completion marker present, **row counts matching exactly**: 75 sessions / 452 scans
/ 17 BOMs / 17 users) plus an app tarball (22 MB, source + `.env` + migrations). Copied **off-box** to
`backups/client-pre-upgrade-20260922/` — a backup on the machine being upgraded is not a backup. Not
restore-tested: the client's DB role lacks `CREATEDB`, so no scratch database could be made there.

### The deploy FAILED, and the cause was a latent bug in the update script

The overlay, rebuild and all eight migrations succeeded. The **service then failed to start**, in a
restart loop:

```
Changing to the requested working directory failed: Permission denied
Failed at step CHDIR spawning /usr/bin/node
```

The script's post-overlay step is `chown -R "$BUILD_USER":"$BUILD_USER" "$APP_DIR"` — the whole tree
is handed to the build user so the rebuild can write — and it then **never re-locks it**.
`lock-app-dir.sh`'s own header states the required order for an in-place upgrade — *unlock → rebuild
→ lock* — and this script had no lock step at all. The extracted tree landed at `750`, so `smt-app`
is "other" and is denied its own working directory.

**Why it surfaced now and not before:** the failure is **umask-dependent**. This machine's root umask
is 027, so directories extract at 750. A machine with umask 022 would produce 755, `smt-app` would
traverse fine, and the bug would stay hidden. It also only bites on a release that actually changes
the tree's contents.

**Fixed** in `update-client-v2.6.0.sh`: a step **5d** runs `lock-app-dir.sh lock` after the migrations
and **before the service start**, and dies loudly if the script is absent rather than leaving the
service unable to start. (The script is gitignored by design — `.gitignore:231` — so this lives
locally and is copied to the client out of band.)

**Recovery:** the script's own trap restarted the previous build, and the canonical permissions were
restored with `lock-app-dir.sh lock`. The service came up immediately. No data was lost — the schema
changes are additive and the old code ignores the new columns.

### Backfill

The script died before its backfill step, so it was run by hand:
`./node_modules/.bin/tsx scripts/backfill-bom-snapshots.ts --apply` from
`artifacts/api-server`, as root with `DATABASE_URL` passed explicitly.

Two things blocked it first, both worth knowing:

- Running it as **`smt-app`** fails on `EACCES mkdir /home/smt-app/.cache/node/corepack/v1` — that
  account is a system user with no home, so pnpm/corepack has nowhere to write.
- The **root** `node_modules/.bin/tsx` does not exist; tsx lives at
  `artifacts/api-server/node_modules/.bin/tsx`.

**Result: 67 sessions snapshotted, 68 of 68 with a BOM now frozen.**

### Verified after deployment

| | |
|---|---|
| Service | active, **0 restarts**, stable |
| App on its LAN address | `http://192.168.10.114:4000/` → 200 |
| `/api/health` | 200 |
| CSS / JS assets | 200 `text/css`, 200 `text/javascript` — no CORS/blank-page trap |
| Migrations | 11 present and applied |
| Tree | LOCKED (canonical root:smt-app) |
| Data | intact and **growing during the deploy** — 77 sessions / 458 scans, i.e. operators were working |

One incidental confirmation the new code is live in production: a session created after the deploy
**already carried a `bom_snapshot`** before the backfill ran — the snapshot-at-creation path working
on the shop floor.

## Deviations: QA's write-up, the signed copy, and a place in the report

**Built 2026-09-23.** This completes the "deviation QA detail and attachments" work. Migration `0014`, the
schema and the routes had landed earlier in the same session; nothing consumed any of them, so the feature
was unreachable from the screen QA actually works on. What was built here is the half that reaches the user,
plus the report section the third column was named for.

### What was dangling, precisely

Three things existed with no consumer anywhere in the codebase:

| Added by 0014 | Written by nothing | Read by nothing |
|---|---|---|
| `qa_detail` | — | — |
| `include_in_report` | — | — |
| `deviation_attachments` | routes only, no screen | routes only |

The comment on `include_in_report` describes what it controls — *"whether the deviation is printed in the
changeover report"* — and the report did not print deviations **at all**. `routes/sessions.ts` referenced
`component_deviations` in exactly one place, `countPendingDeviations`, the closure gate. So the column was
correct about a report that did not yet exist.

### Decisions

**1. The write-up and the toggle ride WITH the verdict.** `decisionInput` gains `qaDetail` and
`includeInReport`, so one Approve click persists all three of the token's fields together. The alternative —
a separate save before deciding — puts the record one forgotten click away from being lost, at the exact
moment QA is forming the judgement it describes. The update stays a single compare-and-set on
`qaStatus='pending'` (see "Review chunk E"), so carrying two more columns does not reopen that race.

**2. `PATCH /deviations/:id` is kept, and currently has no UI caller.** Its own comment scopes it to
corrections *after* the decision, which is a real need — the queue only ever shows pending rows, so there is
no screen for it yet. Recorded rather than deleted: it is a deliberate API and a plausible next slice.

**3. A REJECTED deviation is still printed.** The report is the record of what the changeover actually ran,
and a substitution that was raised and refused is part of that history — dropping it would leave the one case
a reviewer most wants to see as the only one with no trace. The QA column is the one cell rendered in colour,
precisely so a rejection is findable on the page.

**4. The section is omitted entirely when there is nothing to print** — no deviations raised, or QA ticked
every one out. A clean changeover's PDF and XLSX are byte-for-byte what they were before this change. Same
for the XLSX sheet: `Deviations` is added to the workbook only when it has rows, so the two-sheet workbook
stays the default.

**5. Attachments are stored as `bytea`, and images are re-encoded to WebP on upload.** The reasoning is in
the migration header and is not repeated here. One implementation note: `sharp` is imported **lazily** inside
the route, so a machine where the native build failed loses the compression and not the API — the upload
still stores the original bytes. The client shows the original size alongside the stored one, so what the
conversion saved is visible rather than assumed.

### Verification

| | |
|---|---|
| api-server typecheck | clean |
| feeder-scanner typecheck | clean |
| integration | **14 files / 97 passed / 5 skipped / 0 failed** (was 94 — 3 new) |
| api-server unit | 34 files / **350 passed** / 9 skipped |
| feeder-scanner unit | 7 files / **64 passed** |

Schema applied to `smtverify_scratch` via `push-force` + `seed:users`; migration 0014 was already applied to the
dev database `smtverification` before this work — confirmed against `information_schema` (`qa_detail`,
`include_in_report` both present) and `to_regclass('deviation_attachments')`.

**Not browser-verified.** The QA card's file picker, the WebP round trip through a real phone photo, and the
new PDF section are the pieces that need eyes — the same gap the handover UI has.

### The next update script must widen its glob

`update-client-v2.6.0.sh` applies `000[6-9]_*.sql 001[0-3]_*.sql`. **`0014` is outside that pattern**, and
`[ -f ] || continue` makes a skipped migration a silent no-op — the failure mode recorded above, where the
client runs an API against a schema it does not have. The glob for the next release needs `001[0-9]_*.sql`.

## The dev API was two days stale, and the deviation form could not be submitted

**Found while testing 2026-09-23.** Two errors in the browser console, two unrelated causes. Recording both
because the first will happen again on every dev session, and the second cost real failed submissions.

### The running API was a build from 2026-09-21

`systemctl status smtverify-api` showed the process started at **01:10**, `dist/index.mjs` written at
**10:42 on 09-21** — two days and one whole feature behind the source. The systemd unit runs the **prebuilt**
`dist`, and a `systemctl restart` does **not** rebuild it, so every route added since 09-21 was simply
absent. The console showed it plainly:

```
GET /api/deviations/<id>/attachments -> 404
```

while the same request against source returned 200. Proven by grep rather than inference: the old bundle
matched `sessions/:sessionId/deviations` (a pre-existing route, which is why the queue *looked* half-wired)
and contained **zero** occurrences of `attachments`.

**Fixed:** `pnpm --filter @workspace/api-server run build` then `systemctl restart smtverify-api`. Verified
after the restart: attachments list `200 {"attachments":[]}`, upload `201` with `"converted":true` (WebP from
a PNG probe — so `sharp` is installed and working), delete `200`, `/sessions/98/report` carrying the
deviation, and `/report/pdf` rendering **101,941 bytes** of `application/pdf`.

This is the same trap `flow.md` §1 records. The new part is that it is **silent**: nothing warns, the old
code serves happily, and the symptom is a 404 on a route that exists in the tree.

### "Using instead" was read-only, so a blank one dead-ended the form

The two `400`s in the journal were **POST**s (`"method": "POST", "url": "/api/sessions/98/deviations"`), not
the list fetch the console URL made them look like. Reproduced deliberately — the raise route refuses three
things, all correctly:

| Body | Response |
|---|---|
| `deviationComponent: ""` | 400 `deviationComponent is required` |
| `feederNumber: ""` | 400 `feederNumber is required` |
| `standardComponent` of 250 chars | 400 `String must contain at most 200 character(s)` |

The operator hit the **first**. `Raise Deviation` renders when a feeder is in hand — which includes a feeder
that has merely been *scanned*, with no mismatch — and the draft then falls back to
`scanInput.trim()`, empty because the input is cleared after the feeder scan. The form opened with
"Using instead" **blank and read-only** (a display `row()`), and Send was gated only on the reason. So the
form was submittable and could never succeed. The journal tells the whole story: two 400s at 03:57:45 and
03:57:53, then a success at 03:58:51 — the moment the operator scanned `Z009C-706CS001A0Y`, caused a real
mismatch, and reopened the form pre-filled.

**Decision: make the field editable, and gate Send on it.** The alternative — hiding the button unless a
mismatch exists — would forbid declaring a substitution the operator already knows about, and would leave
the same dead button in a different place. The two fields above it stay read-only: the feeder and the BOM
part are what was *scanned* and cannot be typed; the substitute is not always a scan.

Test: `artifacts/feeder-scanner/src/feeder/__tests__/DeviationModal.test.tsx`, 3 cases. The first fails
against the old markup outright — there was no field to find, only a styled `div`.

### Verification

api-server rebuilt and restarted; feeder-scanner typecheck clean; client suite **8 files / 67 passed**.
Every probe artifact removed afterwards (the uploaded PNG was deleted through the route).

### A third 400 the console had not shown yet: the 200-character cap on `standardComponent`

Checking the three validated fields turned up a fourth failure mode that had not fired yet. The client sends
the feeder's **whole candidate list** as `standardComponent` ("MPN1 | MPN2 | ..."), because that is what QA
needs to see on the card. The cap was **200**. Measured against the live BOM rather than guessed:

```
select max(length(concat_ws(' | ', mpn_1 … mpn_8, internal_part_number))) from bom_items …
  longest: 215 | rows over 200: 1 | rows: 69
```

**One BOM row in this shop already exceeds it** — and that count is a floor, because the real string comes
from `buildCandidates().map(value)` and carries more entries than the query reconstructs. Raising a
deviation on that feeder would have been refused with `String must contain at most 200 character(s)`, on that
row only, which reads as an intermittent fault rather than a rule.

**Decision: raise the cap to 500** rather than stop sending the field. The list is what QA approves against;
truncating it would hide alternatives, and dropping it would make the server store `mpn1` alone — a single
part where the record currently holds every accepted alternative, including in the deviation already raised
on session 98. 500 fits eight 45-character MPNs with separators, and remains a guard against a runaway
string: `bom_items` columns are themselves uncapped, so this was never a business rule.

Verified live: a **389-character** candidate list now returns 201 and stores intact (probe row deleted
afterwards). Pinned by an integration case asserting a list longer than the 215 actually observed.

**Final state after these fixes:** integration **14 files / 98 passed / 5 skipped / 0 failed**; client suite
**8 files / 67 passed**; both typechecks clean; API rebuilt (04:10:42) and restarted (04:10:49).

## The approved deviation now actually carries the part — and only an approved one does

**Built 2026-09-23, after the operator tested the flow end to end.** Three holes, found by asking what
happens *after* QA says yes. They point in opposite directions, which is why neither showed up as an error:
the loading screen was too strict and the splicing screen was far too loose.

### 1. Approval changed nothing on the loading screen

`POST /sessions/:id/scans` never read `component_deviations`. Its only use of the table was
`countPendingDeviations`, the closure gate. So a deviation could be raised, approved, and signed off — and
the operator **still had to scan the BOM part anyway**, because the substituted part was refused as an MPN
mismatch on every attempt. The approval gate was decorative on the very screen it was raised from.

The client never even reached the server: `ActiveSession` refuses a mismatch locally
(`if (!match) { showErrorAlert(...) }`) and only POSTs scans that already matched. So both ends needed the
rule, and both now have it.

- **Server**, one choke point before `// === STEP 4: SAVE TO DATABASE ===`: when `scanStatus === "reject"`,
  look for an **approved** deviation on this session whose feeder matches (`sameFeederNumber`, the same
  comparison the BOM rows use) and whose `deviationComponent` equals the scanned value. Found → `ok`. Placed
  after the mode branches so **one rule covers every reject path instead of four**. It cannot fire on the
  bypass path or the alternate-row path — those already accepted the scan.
- **Client**: the same lookup at the moment of a mismatch.

**Recorded as `matchingAlgorithm: "deviation"`.** Without it the scan row is indistinguishable from a clean
BOM match, and the report would quietly present a substituted part as the BOM part.

### 2. Splicing accepted REJECTED deviations

`findDeviationForSpool` matched a deviation on feeder + component and **never looked at `qaStatus`**. So a
deviation QA had explicitly refused still let the spool through on the splicing screen. Its own comment
claimed "It does not approve anything: QA still decides" — by then QA already had, and the answer was no.
**Fixed**: approved only.

Together these two are the rule the shop asked for: **check the BOM first; if it does not match, check the
approved deviation — and the component has to match.**

### 3. "It still says pending" — the operator never learned QA had decided

QA works in a different browser. The operator's list was fetched once and invalidated only when *they* raised
another deviation, so the badge sat amber until a reload. The lookup above now **refetches at the moment of a
mismatch** — the only moment the answer matters — rather than polling, which would put a request in front of
every scan on a handheld scanner. React Query's default refetch-on-focus still covers the idle case; a live
push would mean a new transport, which the notification architecture deliberately avoids.

### Boundaries, asserted rather than assumed

The tests pin the three ways this could have been too generous, because each would be a real escape:

| Probe | Expected |
|---|---|
| substituted part, deviation not yet raised | `reject` |
| substituted part, deviation raised but **pending** | `reject` |
| substituted part, deviation **rejected** | `reject` |
| substituted part, deviation approved | `ok`, `matchingAlgorithm: "deviation"` |
| a **different** non-BOM part on the same approved feeder | `reject` |
| the same component on **another changeover** | `reject` |

One session per probe: a feeder with an `ok` scan is refused as a duplicate, so a session cannot be scanned
twice — which is also the real flow, since the operator's first attempt is *rejected*, and that is why the
second is allowed at all.

**Verification:** integration **14 files / 101 passed / 0 failed** (was 98), client **8 files / 67 passed**,
both typechecks clean. API rebuilt and restarted 04:22:50.

### Decision: approving a deviation does NOT mark the feeder verified — the reel is still scanned

**Asked 2026-09-23, after session 103 looked like the approval had failed.** It had not.

The deviation on 103 was raised for **FL-34** declaring **`Z009C-706CS001A0Y`** — which is FL-34's *own*
`internal_part_number` (bom_items 88), so it declared no substitution at all. FL-34 had also never been
scanned: the only two scans on that session recorded `FL33` and `FL35`. The row was pending because nothing
had been scanned for it, not because anything was refused. The journal is unambiguous — after the approve at
04:44:10 there is **no scan POST at all**, only the 15s polls.

**The question put:** should approval alone flip the feeder to verified?

**Decision: no.** The operator scans the reel, and the approved deviation is what makes that scan pass. Three
reasons, and the third is the one that decided it:

1. The deviation says what *will* be used. The scan says what *was* loaded. They are different facts and the
   changeover record needs both.
2. A feeder marked verified with no scan row is a verified feeder with no evidence — the report would show a
   component nobody ever checked.
3. **The scan is what captures the LOT CODE.** A deviation records a component and a reason; the lot/spool
   label is captured at the scan's lot step. Completing a feeder from the approval alone would leave that
   component with no lot traceability in the changeover report — quietly, and only for substituted
   components, which are exactly the ones a customer audit will ask about.

**How to complete FL-34 on 103:** scan the reel (`Z009C-706CS001A0Y`). It matches the BOM directly through
the internal part number, so it passes with no deviation involved.

**Recorded because the opposite change is superficially attractive** — "QA approved it, why scan again?" — and
would delete scan rows and lot codes for substituted components without anything failing loudly.

### Splicing had the same rule at step 3 but not step 2 — the operator never got there

**Found 2026-09-23**, one question after the loading fix: *"ok it accept it in the loading but what about the splicing"*.

Splicing walks six steps: feeder → **old spool** → new spool → lot → …. The deviation fallback had been added to the **new spool** step only. The **old spool** step — one step earlier — still refused anything that was not the BOM part
(`OLD_SPOOL_BOM_MISMATCH`), with `bomBypass` as its only escape.

That is the step a substituted reel fails hardest. The operator loaded the substitution during the *loading*
phase; the spool sitting on the feeder when splicing starts **is** that reel, so the old-spool scan presents
exactly the component the BOM rejects. The new-spool rule was unreachable — fixed behind a door that was
already locked.

**Fixed as one rule, not two copies.** `acceptUnderDeviation(parsed)` resolves a spool against this session's
approved deviations and returns a `MatchResult`, and **both** spool steps call it before recording a failure.
The three near-identical tails in the new-spool branch (deviation accepted / bypassed / matched) collapse into
one shared tail, so the two steps can no longer drift apart — which is exactly how this happened.

**CORRECTION (same day, found by testing).** The claim that first stood here — that `POST /sessions/:id/splices`
does not validate the spool at all, and that the client is the only gate — is **wrong**. It was inferred from
`verifyMPN` appearing only in the scan route, and the splice route uses a different helper,
`verifySpliceMpn`, plus an allocation check that returns `WRONG_FEEDER_ALLOCATION` / `OLD_SPOOL_BOM_MISMATCH`.
Grepping for one symbol is not a search for the behaviour. The server validates **both** spools, and the
consequences of the mistake are below.

**Not covered by a test.** The client suite tests `utils/` and one component; there is no page-level harness
for `Splicing.tsx`, so this is browser-verified only — the same gap the handover UI has. The rule itself is
the one the loading screen already pins in the integration suite.

## Splicing, second pass: the server refuses what the client accepts

**2026-09-23, from a 400 on `POST /api/sessions/103/splices`.** One bug of my own, and one design hole the
first splice fix had not reached.

### My bug: the barcode came out empty

`acceptUnderDeviation` synthesised the match with `field: "internalId"`, hardcoded. That field is not
decoration — the splice payload takes the barcode from it (`spoolFieldValue(spool, match.field)`), so when the
part sat in `mpn1` and `internalId` was blank, `newSpoolBarcode` was `""` and the route refused with
`feederNumber, operatorId, and newSpool.barcode are required`. The whole workflow scanned, then lost at the
save. Confirmed by replaying the body before touching anything:

| Body | Response |
|---|---|
| `newSpoolBarcode: ""` | 400 `feederNumber, operatorId, and newSpool.barcode are required` |
| `newSpoolBarcode: "Z009C"` | 400 `WRONG_FEEDER_ALLOCATION` — the one below |

**Two fixes, both at the root:** `findDeviationForSpool` now returns **which field** carried the part and
`acceptUnderDeviation` uses it; and `spoolFieldValue` falls back to the raw barcode when the chosen field is
empty. The second is a no-op on every existing path — a BOM match only ever names a field that has a value —
so it guards the class, not just this instance.

### The hole: the splice route re-validates, and knew nothing about deviations

`WRONG_FEEDER_ALLOCATION` is the route's **own** spool check (`verifySpliceMpn` + the allocation guard),
not the client's. So fixing the barcode alone just moves the failure one step later: the operator saves a
spool the loading screen accepted, and the server refuses it. **The scan route's rule was added to the scan
route only.**

**Fixed by mirroring it here**: `approvedDeviationFor(barcode)` looks up an approved deviation on this session
naming exactly that spool, and both spool steps consult it before refusing. The synthesised match mirrors the
bypass shape exactly (`matchedField: "internalPartNumber"`, `status: "alternate"`) so everything downstream
treats it as an accepted alternate, with `matchedAs` naming the deviation so the record says why.

**Pinned by an integration test** — the client cannot be trusted to be the only gate, so the assertion lives
where the refusal does: not-approved → 400, raised-but-pending → 400, approved → **201**, and a *different*
non-BOM spool on the same approved feeder still 400.

**Verification:** integration **14 files / 102 passed / 0 failed**, client **67 passed**, both typechecks
clean. Not written to session 103 — that save would add rows to the append-only audit chain, which cannot be
undone — so this was verified in the scratch database.

## v2.7.0 to the client — the deploy succeeded, and the script's last two steps could not run

**Deployed 2026-09-23.** Tag `v2.7.0` (commit `6acd999`). Client `ucalelectronics98@192.168.10.114`.

### The two traps were both real, and both avoided

1. **Nothing was committed.** Everything from this session was uncommitted, and
   `package-release.sh` ships `git archive <TAG>` — packaging as asked would have produced a tarball
   identical to v2.6.0 and changed nothing on the client. **Committed and tagged first.**
2. **`0014` was outside the update glob.** The v2.6.0 script applied
   `000[6-9]_*.sql 001[0-3]_*.sql`; `0014_deviation_qa_detail_and_attachments.sql` matched neither, and
   `[ -f ] || continue` makes a miss silent. **Widened to `001[0-9]_*.sql`** and verified by expanding the
   glob before shipping — nine migrations listed, 0014 among them. The client had been three migrations
   behind before this release and would have been one behind after it, with an API querying columns the
   database did not have.

### What the deploy did

Backup **3.1 MB** first, then overlay → build → migrations (**all nine applied, 0014 confirmed in the log**)
→ re-lock → service start → smoke test. The service came up healthy on **4000**, and the asset check
returned `200 text/css` and `200 text/javascript` — no CORS/blank-page trap.

**The re-lock fix from v2.6.0 held.** The tree was handed back to `root:smt-app` before the service started,
so the "Permission denied / CHDIR" failure that took v2.6.0 down did not recur.

### The script's LAST TWO STEPS CANNOT RUN, and this is why

Step 5d locks the tree to `root:smt-app` at 750/640. **Both steps that follow run as `$BUILD_USER`**, which
after the lock cannot even `cd` into it:

```
== Backfilling BOM snapshots ==
sh: 1: cd: can't cd to /home/ucalelectronics98/smt-verification
== Generating license activation string ==
Update did not finish.
```

The backfill warns and continues. The license step is fatal — `die "license generation failed"` — so the
script reported failure **with the app already up and healthy**. This is the SAME failure v2.6.0 hit: there
the backfill was run by hand, and the ordering bug was never noticed because the deploy had already died
earlier for a different reason.

**Fixed in the v2.7.0 script: both steps now run as root**, which reads a locked tree. The backfill also
invokes `artifacts/api-server/node_modules/.bin/tsx` directly rather than through `pnpm`, which needs
corepack and a writable cache — the recipe recorded when v2.6.0's backfill ran by hand.

**Still to run on the client** (the deploy could not): the backfill, and the license line for new devices.
Both are in the script's own warning text. The app itself does not depend on either — it is serving.

### Verification not completed, and why

Mid-verification this machine **lost its route to the client**: it is now on `192.168.3.189` (Wi-Fi) with no
route to `192.168.10.0/24` at all, so `ping`, SSH and `curl` all fail. Earlier in the same session SSH to
`192.168.10.114` worked repeatedly. **This is a network change on the development machine, not a client
failure** — and it is the reason the last checks below come from the script's own output rather than a fresh
probe. Confirm the client from a machine on that subnet:

```
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.10.114:4000/api/health          # expect 200
curl -s -o /dev/null -w '%{http_code}\n' \
  http://192.168.10.114:4000/api/deviations/00000000-0000-0000-0000-000000000000/attachments
```

The second is the discriminator: **401 means the v2.7.0 route is being served, 404 means the old build is
still running.** It is how the stale dev build was caught earlier today.

## The splicing page reloaded itself every 10 seconds — a poll that claimed the session was unknown

**Reported 2026-09-23:** *"the page has reload animate after each 5 to 8 sec"* on splicing.

**Cause.** `SessionProvider` polls `/api/verification/sessions/active` every 10 seconds, and
`loadActiveSession()` called **`setLoading(true)` on every invocation — including the poll.** Two consumers
gate their entire view on that flag:

| Consumer | What it renders while `loading` |
|---|---|
| `components/AppShell.tsx:204` | the shell's own loading state |
| `feeder/pages/Splicing.tsx:1105` | `"Loading splice workflow..."` — **in place of the whole workflow** |

So every 10 seconds the workflow was torn off the screen, the fetch resolved, and it came back. The 5–8s
figure is the interval plus how long the fetch takes to return and settle. Mid-splice, with a spool in hand,
that is indistinguishable from the page reloading itself.

**Fixed at the source, not in the consumers.** The periodic refresh is now **silent**:
`loadActiveSession({ silent: true })` skips `setLoading(true)`; the poll still updates `activeSession`
exactly as before. Nothing else about the flag changed, so the first load still shows the loader, and every
other consumer is fixed by the same line. A `silent` parameter on the loader rather than a guard in
`Splicing.tsx` is deliberate — the second consumer is the app shell, and a per-consumer guard would have left
it flashing.

**Checked at the same time, and NOT the cause:** `AppShell`'s own `displayLoading` is only ever set to
`false`, never back to true. `ActiveSession` uses React Query's `isLoading`, which in v5 is true only for the
first load — `isFetching` is what a refetch sets — so its polling cannot reproduce this. The pattern to avoid
is a **plain `useState` loading flag toggled by a timer-driven function**.

**No automated test, and this one is worth one.** A test was written against `SessionProvider` with fake
timers and removed after three attempts: `advanceTimersByTimeAsync` loops against React's own scheduling
under fake timers and never returns, and a synchronous `advanceTimersByTime` deadlocks the same way. The file
was deleted rather than left hanging in the suite. **The behaviour is therefore verified by reading, not by a
run** — if it recurs, the fix to look for is a `setLoading(true)` reachable from an interval.

## The report was missing every remark, and every operator but the last

**Reported 2026-09-23:** *"i cant see the remark of the deviation component on the report ... and also the handover
session has only the last operator data but i want all the name of the supervisor and operator and qa persons."*

Three separate gaps, and the middle one was mine.

### 1. `remarks` was never in the report payload

`loadReportDeviations` selected `reason` and `qaDetail` but **not `remarks` or `qaRemarks`** — so the printed
record carried why a substitution was raised and never what the operator (or QA) wrote about it, which is the
one free-text field a reviewer actually reads. The earlier deviations section was built from this same query,
so the omission was baked in from the start.

**Added both**, and they now travel to all three outputs:

| Output | Where the remark appears |
|---|---|
| on-screen report | a REMARKS column, with QA's note beneath the operator's |
| PDF | a Remarks column (`QA: …` appended under the operator's remark) |
| XLSX | separate `Remarks` and `QA Remarks` columns |

### 2. The on-screen report rendered no deviations at all

Only the PDF and XLSX had a deviations section. The report page — the thing with the Customize panel — showed
nothing. **Added a COMPONENT DEVIATIONS section** and a **Deviations checkbox in the Customize panel, ON by
default**, matching the existing PASS / FAIL / Spool / Splices / Alts / Latest pattern.

**The toggle filters the SCREEN view only**, like every other checkbox in that panel — the PDF and XLSX are not
generated from this page's state. What is printed is controlled per deviation by QA's "print in report" toggle
(`include_in_report`). Two switches, deliberately: QA decides per deviation what belongs in the signed record;
the operator decides what to look at on screen.

### 3. Every handover was in the payload and nothing rendered it

`handovers` has been in the report payload since Spec 4.7 — one entry per shift segment, each with the operator
pair and the supervisor/QA **named at accept**. **Neither report read it.** Both showed only the session row's
names, and `sessions.operator_name` is *rewritten on every handover accept*, so a changeover that ran across
three shifts printed one operator and silently lost the other two. Confirmed live on session 105: **2 handover
segments**, session row naming **1** operator.

**Added a SHIFT HANDOVERS section** to the on-screen report, a **Shift Handovers table** to the PDF before the
Approvals block, and a **Handovers sheet** to the XLSX — all three listing every segment: from/to operator,
shift output, remark, the supervisor and QA recorded at that accept, and the timestamps.

The Approvals block still shows the session-level pair, unchanged — it is the creation-time record, and the new
section is what makes the continuation names visible rather than replacing them.

**Verification:** integration **14 files / 102 passed / 0 failed** (the report test now asserts both remarks),
api-server unit **350 passed**, client **67 passed**, both typechecks clean. PDF renders on a real handover
session (93,873 bytes). **Not browser-verified** — the two new on-screen sections have never been rendered.

**Not yet on the client:** this is source only. v2.7.0 is already deployed and does not contain any of it.

### The new sections printed ten blank pages

**Found 2026-09-23 by opening the generated PDF rather than trusting it.** The demo changeover produced an
**11-page** report: page 1 correct, page 2 carrying nothing but the subtitle *"2 handover(s) recorded during
this changeover"*, pages 3–11 empty frames.

**Cause.** The Shift Handovers header was drawn at the very bottom of page 1. PDFKit flows `text()` onto a
fresh page on its own when it does not fit, so the title and subtitle landed on page 2 while the caller kept
drawing rows at the old `y` — and kept paginating.

**Fixed with one guard, `ensureRoom(needed)`, called before a section header and before the Approvals block**:
if there is not enough room, break the page first. Break **before** the header rather than letting the header
break itself — the caller's `y` has to move too. That is the whole bug; the header helpers were never wrong
in isolation, they were given no room check.

**Result: 11 pages → 2.** Checked the existing reports at the same time — sessions 98 and 103 render 2 pages,
105 renders 1, none with a stray blank run.

**Worth remembering:** this class of fault is invisible to the tests. Every assertion passed while the PDF had
ten blank pages in it, because a PDF "renders" whether or not what it renders makes sense. It took converting
the output to images and looking at it.

## BOM import: a 12 KB file came back "500 Internal Server Error"

**Reported:** importing a BOM with more than ~30 component rows failed with `500 Internal Server Error`. The
wizard's own file was 12 KB. Wanted: up to **300 component rows in one program**.

It was not one bug. It was four, stacked, and the first one is the only one the user could see.

**1. The body never reached the route.** `app.ts` mounted `express.json({ limit: "10kb" })` **globally**. The
CSV wizard posts the whole parsed sheet as one JSON array, so a 300-row program (~91 KB measured, ~150 KB with
all eight make/MPN pairs filled) died in the parser. Because `express.json` is registered at line 184 and the
BOM router is mounted at line 242, `next(err)` skipped every route and jumped straight to the 4-arg error
handler. Measured on a scratch app replicating both: **30 rows = 8,981 B → 200; 40 rows = 11,991 B → 500, and
the route handler's invocation count proved it never ran.** That is the ~30-row wall, exactly.

**Fixed** by mounting a larger parser on that one path, ahead of the global one:
`app.use("/api/bom/:bomId/import", express.json({ limit: "5mb" }))`. body-parser leaves an already-parsed body
alone (`req._body`), so the global 10 KB parser steps aside for that path only. Verified, not assumed — the
same scratch app shows 300 rows → **200, 300 rows**, while `/api/bom/:bomId/other` with a 20 KB body is still
rejected at 10 KB with **0 handler invocations**. The param path in `app.use` does compile and match under
Express 5's path-to-regexp v8; if it ever stops matching, the fallback is the `/api/bom` prefix, which *would*
widen every BOM write and should not be taken quietly.

**2. The error handler lied about the status.** The handler always answered `res.status(500).json({ error:
"Internal Server Error" })`, discarding `err.status`. body-parser's rejection is a **413**. So "your upload is
too big" was reported as a server crash. **Fixed** by honouring `err.status`/`err.statusCode`: 413 →
"Request body is too large", `entity.parse.failed` → "Malformed JSON in request body", everything else keeps
the 500. Checked first that nothing in the codebase throws an error carrying a `status` — only body-parser
does — so the blast radius is exactly those two cases.

**3. One bad row lost the whole batch.** The per-row `try/catch` sat *inside* a single `db.transaction`, and it
covered **only the INSERT**. Postgres has no per-statement rollback: the first failure aborts the transaction,
and the **duplicate-check SELECT at `bom.ts:720` — which is outside the try** — then throws `25P02` straight
out of the transaction callback. drizzle rolled back and the route's outer catch returned 500 with
`imported: 0`, discarding the rows that had already inserted. Measured: 5 rows with one poisoned
`requiredQty: "99999999999999999999"` → **0 of 5 imported, errors: ["Internal server error"]**.

**Fixed** by wrapping only the insert in a nested `tx.transaction(...)`, which drizzle's node-postgres driver
emits as `SAVEPOINT` / `ROLLBACK TO` (`drizzle-orm@0.45.2/pg-core/node-postgres/session.js:205`), so a bad row
rolls back itself and the rest still commit. The quantity is also **validated before the insert** now: empty →
1, otherwise it must parse to an integer in `1…9_999_999_999` (`quantity` is `numeric(12,2)` — 10 integer
digits). Previously an unparseable quantity was silently stored as `1` and an oversized one overflowed the
column.

**4. A failed import left an empty BOM.** The client creates the header (`POST /api/bom`) and the items
(`POST /api/bom/:id/import`) in two requests, so when the second died the header stayed — which is why the user
saw "the empty bom is generated". **Fixed** in both callers (`BomImportWizard.tsx`, `ManualEntryForm.tsx` — the
latter is live on the BOM manager page and had the identical defect): on failure, `DELETE /api/bom/:id` moves
the orphan to Trash, and if even that fails the toast names the BOM to remove by hand. Cost: this fires the
route's normal `BOM_DELETED` audit + QA notification.

**Verification.** New `__tests__/integration/bom-import.test.ts` pins all three server behaviours — 300 rows
imported, one bad row costs only itself (299 imported, one named error), and an oversized body reports **413
not 500**. The 300-row case asserts the payload is **> 10 KB**, so the test fails loudly rather than going green
if the payload ever shrinks under the old cap. Integration suite **15 files / 105 passed** (was 14/102), API
unit **350 passed**, client **67 passed**, both typechecks clean. Against the **rebuilt and restarted** dev API:
`POST /api/bom/1/import` with 10,871 B and no session → **401** (it parses now; the old build answered a fake
500 before auth), and `POST /api/bom/1/items` with 20 KB → **413 "Request body is too large"**.

**Not verified end-to-end in the browser**, and **not on the client** — v2.7.0 is deployed and predates all of
this. No migration is involved.

## v2.8.0 to the client — and the deploy script's root fix is confirmed

**Deployed 2026-09-24**, commit `b3bc66b`, tag `v2.8.0`. Ran clean end to end on the first attempt.

Four commits, cut as one release: the splicing 10-second poll fix (`3747ce4`), report remarks + every handover
name + a deviation that carries the part + the PDF pagination fix (`f82e5df`), the BOM import (`cd1faf3`), and
docs. Dependencies were unchanged since v2.7.0, so no `pnpm install` was needed on the client, and the release
adds **no migration** — the client was already at `0014`.

**Both v2.7.0 failures are fixed.** The two steps that had silently failed after the re-lock —
`ok: BOM snapshots backfilled` and `ok: Generating license activation string` — both reported success this time,
which is the root-user change in the script proving itself. The migration step re-applies the whole 0006–0014
set by design; the log is a wall of "already exists, skipping" and that is a clean no-op.

**The `sed` trap.** The new script was made by copying v2.7.0 and replacing `2.7.0` → `2.8.0`. That also rewrote
a comment describing *older* releases — it turned "this step silently did nothing on v2.6.0 AND on v2.7.0" into a
false claim about v2.8.0. Caught by diffing the new script against the old one and reading every changed line.
Version strings are only some of the matches; always read the diff.

**Verified from outside this time** — the check that v2.7.0 never got, because the dev machine had lost its
route. It is on `192.168.10.193/24` again. All four probes are credential-free and side-effect-free, because
`express.json` runs *before* auth: health **200**; the attachments route **401** (not 404, so a current build is
running); `POST /api/bom/1/import` with an **over-10 KB** body → **401**, where the old build answered a fake
500; and `POST /api/bom/1/items` with 20 KB → **413 "Request body is too large"**, which proves both that the
rest of the API is still capped at 10 KB and that the honest error handler is live.

**A near-miss worth recording:** the first run of that import probe used a 8,781-byte payload and returned 401,
which looked like a pass — but it was *under* the old 10 KB cap, so it proved nothing at all. Re-ran at 16 KB
and 123 KB. When a test is meant to cross a threshold, assert the input actually crossed it.

**Still unverified:** the four UI paths this release carries were never opened in a browser — the report's
COMPONENT DEVIATIONS section and its `Customize` toggle, the SHIFT HANDOVERS section, the splicing save with a
deviation-accepted spool, and the QA deviation card. They are API-tested only. If something looks wrong on the
shop floor, that is where to look first.

## Session History — tick sessions, download them as one bundle

Session History could only open one report at a time. It now has a checkbox column (desktop table and mobile
cards), a **SELECT ALL SHOWN** control, and a **DOWNLOAD SELECTED** button that fetches each ticked session's
report and hands the operator **one ZIP** — or, for a single tick, the PDF directly.

**Client-only.** No API route, no schema change, no server dependency. Every PDF still comes from the existing
`GET /api/sessions/:id/report/pdf`, called once per ticked row, in order.

**The ZIP is written by hand (`lib/sessionReportBundle.ts`) — `jszip` was deliberately not added.** The client
update script overlays tracked source onto the `node_modules` already on the machine and **never runs
`pnpm install`**, so a new client dependency would break the next client build on a PC that may have no network.
The archive is STORE (no deflate), which costs nothing here: PDFs are already deflated, so it is the sum of its
parts plus ~100 bytes per entry. Ceiling noted in the source: STORE only, no zip64 — fine to ~4 GB / 65535
entries, switch to a real zip library if this ever bundles something that isn't already compressed.

**Cap of 50.** pdfkit renders synchronously on the one Node process, so N ticked sessions is N full PDF builds
that block every other operator's request while they run. Today's database holds 85 sessions, so an uncapped
select-all was a realistic way to stall the API. Select-all stops at the cap; tick more by hand and the button
disables and says why.

**Selection is by id and survives filtering.** Ticking five rows and then searching for a sixth must not silently
drop the first five, so the download reads the selection back from the *unfiltered* list — narrowing a filter
changes the count and the button, never what gets downloaded.

**Operators see no checkboxes.** The PDF route is `requireRole("qa","supervisor","admin")`; the page itself is
open to `operator` too. The download UI is gated to the same three roles, so nobody is shown a control that can
only return 403.

**Verification.** `lib/__tests__/sessionReportBundle.test.ts`, 8 tests: the archive is parsed back (EOCD →
central directory → local headers, names/sizes/data compared), CRC-32 is checked against the standard vector
(`"123456789"` → `0xCBF43926`), an empty selection still yields a valid archive, and — the check that matters for
a hand-rolled binary format — **a real `unzip -t` accepts the output** and `unzip -Z1` lists exactly the members
written. The orchestration is covered with a stubbed `fetch`: one session saves a plain PDF rather than a zip,
three sessions with one 500 save the other two and report the failure per session, and a 403 role reports per
session instead of throwing. Client suite **9 files / 75 passed**, client typecheck clean, production build clean.

**Against the live dev API** (`:3000`), which is the contract the loop depends on: a minted `qa` cookie on
`GET /api/sessions/106/report/pdf` → **200, `application/pdf`, 97,108 bytes, a real 2-page PDF**; the same
request as `operator` → **403**. That 403 is the whole reason the download UI is role-gated.

**Not verified: the React wiring.** No browser ever rendered this. The playwright Chromium in
`~/.cache/ms-playwright` hangs on `about:blank` in this environment (it prints `--version` fine, so the binary
runs; headless init is what never returns), and Playwright itself is not installed — so the checkboxes, the
select-all, and the click-through to a download are **typecheck- and build-verified only**. Same gap as the four
v2.8.0 UI paths above, and the first thing to look at if the floor reports anything odd.

**Also noticed, not touched:** in the mobile card view the Delete button sits *inside* the card's `<Link>`, so
clicking it both deletes and navigates to the report. That is pre-existing and unrelated to this change; the new
checkboxes swallow the click for exactly that reason.

## Session History — a status filter, and bulk delete

Two follow-ups on the same page.

**Status filter.** The Session History list already narrowed to completed/cancelled, so a *status* was the
one field you could see but not filter on. Added a **Filter by Status** select (All Statuses / Completed /
Cancelled) beside date, shift and operator, wired into the same `filtered` predicate. The filter grid went
`lg:grid-cols-5` → `lg:grid-cols-6` to take the fourth control; **Clear All Filters** resets it too.

**Bulk delete, from the tick list.** The selection bar gained **DELETE SELECTED (n)**, next to download. It
posts the ticked ids to a new `POST /api/sessions/bulk-delete` and then invalidates the sessions query, so the
list refreshes in place rather than reloading the page.

**Why a new endpoint rather than looping the existing `DELETE /api/sessions/:id`:** `app.ts` caps the API at
**200 requests per minute per IP**. A loop of 85 deletes walks straight into that shared budget, spends N round
trips, and leaves a half-applied batch with no count to report if one fails. One request, one `UPDATE ... WHERE
id IN (...)`, and `.returning()` so the number reported is the number actually changed — not the number asked
for. The client's 50-row tick cap is a *PDF render* constraint, so the server's own bound is separate and much
looser (500) purely as a guard against an unbounded UPDATE from a hand-rolled request.

**It is a soft delete, the same as the row-level one.** `deletedAt` + `deletedBy`, rows stay in the table, and
they remain recoverable from Trash. The `deletedBy` name lookup was extracted to `resolveDeletedBy(req)` and the
existing single-session route now calls it too, rather than duplicating twelve lines. **`audit_logs` is never
touched** — that HMAC chain is append-only and a session delete has never removed rows from it.

**Verified.** New `__tests__/integration/session-bulk-delete.test.ts`, **7 tests**, run against a real scratch
database: it soft-deletes exactly the ticked rows and stamps who did it, leaves unticked rows untouched, reports
the count it *changed* (a real id plus a nonexistent one → `{deleted: 1}`), rejects an empty list / non-array /
zero / negative / fractional / non-numeric ids **without deleting anything**, refuses an unbounded batch, and
403s an operator and a missing CSRF header. Integration suite **16 files / 112 passed / 5 skipped** (was 15/105),
API and client typechecks clean, client suite 9/75, production build clean.

**Against the live dev API**, after rebuilding `dist` and restarting `smtverify-api` — all four probes
side-effect-free (nonexistent ids only): qa → `{"deleted":0}` **200**; empty list → **400**; `[1,"abc"]` →
**400**; operator → **403**; and with no `X-Requested-With` header → **403 `csrf_header_missing`**, which
confirms the new POST route sits behind the same CSRF middleware as every other state-changing route.

**A trap worth recording:** the first probe run returned **401 on every request including the operator one**,
which reads like a broken route. It was not — the tokens had been minted with a 10-minute TTL and had simply
expired. Re-minted them and the route answered correctly. An "everything is 401" result against a live server
means *check the token's `exp` before suspecting the route*.

**Not verified: the browser**, same as the rest of this page's work. The playwright Chromium in
`~/.cache/ms-playwright` hangs on `about:blank` here, and Playwright is not installed, so the status dropdown,
the delete button and the confirm dialog are typecheck- and build-verified only.

**Cap interaction worth knowing:** select-all stops at 50, so clearing out more than 50 completed sessions takes
two rounds (select-all → delete → select-all → delete). The note beside the buttons says so rather than leaving
"SELECT ALL SHOWN (85)" looking like a misfire.

## Trash Bin — tick items, recover or delete them in one batch

The Trash Bin could only act one row at a time. It now has a checkbox column with a select-all header, a bulk
bar that appears once something is ticked, and **Recover Selected** / **Delete Selected**, both behind the
page's existing confirmation dialog. The dialog lists every ticked item by type and name, and the permanent-
delete variant says up front that session-linked BOMs will be skipped.

**One new route, `POST /api/trash/bulk`** taking `{ action: "recover" | "delete", items: [{ type, id }] }` and
answering `{ action, succeeded, failed: [{ type, id, reason }] }`.

**Partial success is the normal case, not an error.** The per-item delete refuses a BOM that any session still
references (409) — that guard is what stops a force-delete from mutating production history. A batch therefore
has to be able to delete some items and refuse others in the same call, so the response carries both halves and
the UI reports them as `${n} deleted, ${m} skipped` with a per-item reason, rather than a flat pass/fail.

**The guard is shared, not duplicated.** The two per-item operations were extracted into
`recoverTrashItem` / `permanentlyDeleteTrashItem`, and the existing single-item routes now call them too. A
second copy of the BOM guard in the bulk path is exactly how a bulk route ends up deleting something the single
route refuses. Their request/response shapes are unchanged.

**Whole-list validation before anything is applied.** A malformed entry (unknown type, zero/negative/fractional/
non-numeric id, non-object) rejects the entire batch with 400 and touches nothing — discovering a caller bug
half-way through a destructive loop would leave the user unable to tell what actually happened. The per-item
`try/catch` inside the loop is for runtime failures, not for validation.

**An honesty fix the live probe forced.** The first version counted a no-op as a success: recovering a
nonexistent id answered `{succeeded: 1}`. Both helpers now use `.returning()` and report whether a row was
actually affected, so a stale id — another supervisor already removed that row while this list was on screen —
comes back as `{succeeded: 0, failed: [{reason: "no longer in the trash"}]}`. Verified live, before and after.

**A cascade interaction worth knowing:** deleting a BOM deletes its `bom_items` too, so a batch containing both
a BOM and one of its own items reports that item as "no longer in the trash" — correct, but it means a batch is
not simply "N independent rows". The integration test that caught this now uses an item under a BOM that is not
itself in the batch.

**Verified.** New `__tests__/integration/trash-bulk.test.ts`, **8 tests** against a real scratch database:
recover clears the soft-delete stamps, delete removes the row and takes a session's scan records with it, a
session-linked BOM is skipped while its batch-mates are deleted (and the BOM and its protecting session are both
left intact), a stale id is reported rather than counted, one malformed entry rejects the whole batch without
touching anything, the action and list shape are validated, an unbounded batch is refused, and a batch without
the CSRF header is refused. Integration suite **17 files / 120 passed / 5 skipped** (was 16/112), API unit
350 passed, client 9 files / 75 passed, both typechecks and the production build clean.

**Against the live dev API**, after rebuilding `dist` and restarting — every probe side-effect-free: unknown
action → 400, empty list → 400, invalid item → 400, 201 items → 400 `Cannot act on more than 200 items at
once`, and both a recover and a delete of a nonexistent id → `{succeeded: 0, failed: [{"reason":"no longer in
the trash"}]}`.

**Trap hit again:** `systemctl restart smtverify-api` timed out and left the OLD process running — the dist
mtime (16:10:19) was newer than the listening pid's start time (15:49:31). The `kill -TERM` fallback worked
(respawned in ~12s). **Always compare the dist mtime against the listening pid's start time**; a timed-out
restart is not a restart, and `is-active` still says `active`.

**Deliberately not changed:** every trash route, old and new, is `requireAuth` only — any logged-in user can
permanently delete — while the Trash *page* is gated to `supervisor` in `App.tsx`. The new bulk route follows
its siblings rather than diverging. Tightening all of them was offered and declined; it remains a real gap.

**Not verified: the browser**, same as the rest of this page's work — the checkboxes, the bulk bar and the
confirm dialog are typecheck- and build-verified only.

> **Superseded 2026-09-24:** the bulk bar has since been rendered in a real browser (see the P0 entry below) —
> the tick, the "1 selected / Recover Selected / Delete Selected / Clear" bar, and the indeterminate header
> checkbox all render as intended. This paragraph is kept because the gap it describes was real for four days.

---

# UI audit — the P0 pass (2026-09-24)

A full UI/UX audit of all four surfaces (shadcn primitives, `pages/`, `feeder/pages/`, and the dark
`admin/` console — 93 TSX files, ~34,870 LOC) was run against source **and the built CSS bundle**. Four
questions were asked before any code changed: scope (**P0 only**), primary device (**shop-floor tablet/PC**),
design direction (**unify on the token system**), and whether to install a browser (**yes** → Playwright).
The three forks inside the P0 set were settled by a second round: define the missing token rather than rewrite
74 call sites, converge the toast on the system that is actually mounted, and delete the dead hover classes
rather than implement them.

## What was actually broken

**Seventy-four uses of a design token that did not exist.** `@theme` defined `--color-navy-50/400/600/700`
but never bare `--color-navy`, so every `text-navy` / `border-navy` / `bg-navy` compiled to **nothing** — the
built bundle had **0 occurrences** of all three. Tailwind drops unknown utilities silently; there is no build
error. The same defect hid in `border-primary-border` / `border-destructive-border` (button.tsx) and
`--badge-outline` (referenced by the Badge `outline` variant). `hover-elevate` / `active-elevate-2` were dead
a third way: not a theme token at all, and not provided by `tw-animate-css` either.

**The toast feedback in Trash Bin went nowhere.** `sonner` was imported in exactly one file, but `App.tsx`
mounts the **shadcn** `<Toaster />`, which reads from `useToast()`. Sonner's own `<Toaster />` is never
mounted, so every `toast.*` call in `trash-bin.tsx` was a no-op — including the partial-failure warning the
bulk work added, which is the one message that tells the user which BOMs were skipped. Pre-existing at `HEAD`
(confirmed with `git show`), not introduced by the bulk work — but the bulk work made it matter more.

**Fix:** four token definitions (`--color-navy`, `--color-primary-border`, `--color-destructive-border`,
`--badge-outline`), the `hover-elevate` / `active-elevate-2` strings deleted from `button.tsx` and `badge.tsx`,
`trash-bin.tsx` repointed at `@/hooks/use-toast` (6 call sites reshaped to `toast({ title, description,
variant })`), and the `text-black` companions on `bg-navy` corrected to `text-white` — without that last part,
defining the token would have produced black-on-navy at ~1.9:1. `sonner` stays in `package.json` unused;
removing a dependency is a bigger change than this pass warranted.

## Two claims the browser disproved

This is the first time any of this UI has been rendered, and it immediately corrected two things that had
been asserted from reading class names.

1. **"The active tab label is invisible — white on white."** Wrong. `text-white` was dead too, so the label
   fell back to shadcn's own `data-[state=active]:text-foreground` (dark on near-white) and was perfectly
   readable. The `bg-navy text-white` intent never rendered, but nothing was unreadable. The real lesson is
   that the tab **still** did not render navy after the token existed: `ui/tabs.tsx`'s
   `data-[state=active]:bg-background` is specificity **(0,2,0)** and beats `.bg-navy` at **(0,1,0)**, so
   order and `tailwind-merge` never came into it. Fixed by matching the variant —
   `data-[state=active]:bg-navy data-[state=active]:text-white` — which `tailwind-merge` then dedupes against
   shadcn's. Three separate failure modes stacked on one element.
2. **"No horizontal overflow at 375px."** An artifact of a bad assertion. `html, body { overflow-x: hidden }`
   (index.css) clamps `documentElement.scrollWidth` to the viewport, so `scrollWidth > clientWidth` reports a
   false all-clear while content silently clips — there is no scrollbar to warn anyone. Measured correctly,
   `document.body.scrollWidth` is **420 on a 375px viewport**.

## Verified in Chromium

`playwright` added as a **workspace-root** devDependency — deliberately not inside `artifacts/feeder-scanner`,
because the client overlay script ships that tree and never runs `pnpm install`, so a dependency placed there
would break the next client build. Chromium 1243 / headless shell 153.

Authenticating a browser session needs **two** steps, not one: the `smt_token` cookie alone lands on `/login`,
because `auth-context.tsx` only calls `/api/auth/me` when `localStorage["feeder-scanner-auth-session"]` is
`"true"`. Token minted HS256 from the DB (note: `users` has no `username` column — it is `employee_id`).

**17/17 assertions passed, zero console errors.** Active tab `rgb(27,58,107)` with `rgb(255,255,255)` text;
"Create Manual BOM" navy on white; "Import CSV" navy border and navy text; **71 elements now resolve navy
where 0 did before**; the Trash bulk bar renders on tick with an indeterminate header checkbox. Page-level
overflow is clean at **768, 1024 and 1280** (`body.scrollWidth` == viewport) — the shop-floor tablet and PC are
unaffected.

## Found by looking, not fixed — out of the agreed P0 scope

- **The AppShell desktop header does not hide on mobile.** Root cause of the 45px overflow: a
  `flex items-center gap-8` block (clock + "Latest: SMT_…" badge) measures `right=420` on a 375px viewport, so
  the badge clips off-screen on **every** page. Phone-only, hence deferred — but it is one component.
- BOM Manager's tab strip and its Create/Import button row also overflow at 375px; the Trash filter row gives
  the search input almost no width (Type and Sort are fixed `w-40` siblings).
- Unchanged by design, since they are consistency rather than correctness: `button.tsx`'s `outline` and
  `secondary` variants are still byte-identical; 18 distinct `h1` treatments; two button systems (35 files
  import `Button`, 102 raw `<button>`); emoji tab icons beside lucide; `useIsMobile` has zero consumers;
  `src/admin/` is 23 files with **zero** responsive prefixes and hardcoded hex that duplicates the unused
  `--color-admin-*` tokens.

---

# Accessibility pass — touch targets, reduced motion, zoom (2026-09-24)

Second pass, scoped to the tier that matches the stated priority device (shop-floor tablet / PC). That
deliberately excludes the phone-only AppShell header overflow and the responsive rework of `src/admin/`,
both recorded above and still open.

**Touch targets, keyed on pointer type rather than viewport width.** Every interactive control was under the
44px minimum: Button `sm` 32px, Button `default`/`icon` 36px, Input 36px, SelectTrigger 36px, dropdown items
~32px, Checkbox **16px**. The fix is `pointer-coarse:` on the primitives — `min-h-9 pointer-coarse:min-h-11`
and so on — chosen over a `md:` breakpoint because the shop-floor tablet is about 1024px wide: a width-based
rule would make its controls *smaller*, which is exactly backwards. Verified against Tailwind 4.2.2's own
source that `pointer-coarse` exists before relying on it, since a silently-dropped variant is the failure mode
this whole session kept hitting.

The checkbox needed more than a size bump — 16px → 20px is still not a gloved target. Its `::after` now expands
the *hit* area to 44px on coarse pointers without changing how dense the table row looks.

**Reduced motion.** There was no `prefers-reduced-motion` handling anywhere, and four animations ran
`infinite`: the 7s `scanSweep` over every `.scan-surface`, `ringPulse`, `dotPulse`, and `scanGradient`. All
four are consumed by a single file (`feeder/pages/Verification.tsx`), and all four are decorative — the
progress ring still shows progress via `stroke-dashoffset` and the scan result is on screen as text regardless.
`flash-green` / `flash-red` are deliberately **not** disabled: they report scan pass/fail, they animate
background-color only (no motion to suppress), so switching them off would cost real feedback to buy nothing.

**Pinch-zoom.** `index.html` carried `maximum-scale=1`, which blocks pinch-zoom on a shop-floor device held at
arm's length. Removed.

## Verified in Chromium

Re-minted a supervisor session and measured the same page in two contexts — `hasTouch: false` and
`hasTouch: true` — plus `reducedMotion: "reduce"`:

| Control | mouse | touch |
|---|---|---|
| `size="sm"` Button (Recover/Delete) | 32px | **44px** |
| Input | 36px | **44px** |
| SelectTrigger | 36px | **44px** |
| Checkbox (visual) | 16px | **20px** |

`matchMedia("(pointer: coarse)")` was confirmed `false` / `true` in the two contexts, so the variant is
matching on the right thing rather than by luck. The checkbox's expanded hit area was tested **functionally**
rather than by measuring CSS: clicking 14px to the left of a 20px box — outside it, inside the `::after` —
toggled `aria-checked` from `false` to `true`. `.scan-surface::before` reports `animation-name: scanSweep`
under `no-preference` and **`none`** under `reduce`.

Typecheck and production build clean. `prefers-reduced-motion` and `pointer:coarse` both present in the built
bundle, with the emitted rules inspected individually — `.pointer-coarse\:min-h-11`,
`.pointer-coarse\:after\:-inset-3:after` and the rest.

**Incidental observation, not fixed:** selecting a row makes the bulk bar appear *above* the table, shifting
every row down. A second tap at the same screen coordinates therefore lands on a different element — which is
how the cleanup click in the test missed. Harmless (selection is client-side state and was never submitted),
but on a touch device a double-tap in that region will not do what it looks like it should.

**Nothing was submitted.** All browser interaction was read-only or client-side selection; no trash item was
recovered, deleted or mutated, and the scratch token was removed afterwards.

---

# Dashboard correctness, limited content, and the bounded UI fixes (2026-09-25)

The user asked to (1) close the outstanding audit items, (2) check whether the three dashboards' APIs were
"correctly configured or not showing proper values", and (3) make each dashboard show only limited content,
with a "View All" that **navigates to the dedicated page** instead of loading the full thing inline.

(2) turned out to be well founded. Two independent defects, both found by reading the routes rather than the
pages:

**Every dashboard API ignored the soft-delete model.** `routes/dashboard.ts` had **zero** references to
`deletedAt`/`isNull` across all ten endpoints, and `routes/analytics.ts` selected `sessionsTable`,
`scanRecordsTable` and `bomsTable` unfiltered. The scan case is the subtle one: `scan_records` carries no
`deletedAt` of its own — a scan is removed with its session — so "is this scan still live?" can only be
answered through the owning session. Nothing asked. Measured on the dev database:

| | reported | truth |
|---|---|---|
| Total Sessions | **131** | 43 |
| Active Sessions | **89** | 2 |
| Total Scans | **212** | 211 |

Active Sessions was overstated **44×**, because 88 trashed sessions were being counted as live. A supervisor
looking at the dashboard saw 89 boards in progress on a line that had 2.

**The active-session selector had never worked.** `GET /sessions` returns a **bare array**
(`sessions.ts:1029`), but `pages/dashboard.tsx:235` and `pages/real-time-dashboard.tsx:34` both read
`data.sessions`. That property is always `undefined`, so the list was always empty, `sessionId` was never set,
and every real-time query downstream silently fell back to its **all-sessions aggregate** rather than the
session the user had picked. Two other `.sessions` readers were checked and were correct: `AccessControl.tsx`
uses `/admin/active-sessions`, which genuinely returns `{ sessions }`, and `ActiveSessions.tsx` uses
`/verification/sessions/active`, which also returns an object.

## What changed

**API.** A shared `getLiveSessionIds()` in `lib/liveSessions.ts` — one place, because the rule had already
drifted once and eleven call sites re-deriving it is how it drifts again. `routes/dashboard.ts` gained
`scopedSessionIds(requested)` / `scopedScans(ids)`; a requested `?sessionId=` is intersected with the live set
rather than trusted, so asking about a trashed session returns nothing rather than its history. `analytics.ts`
overview, trends and pareto were filtered too.

Two incidental repairs fell out of the same edit: the `alarms` and `operator` endpoints used a
`let query = …; query = query.where(…)` chain, which left it ambiguous whether the second `.where()` replaced
the first condition or added to it — rewritten as one explicit `and(...)`, so the mismatch filter cannot be
silently dropped. And `GET /sessions` had a dead `bomMap` read (it selected *all* boms to map ids already in
hand).

**Deliberately NOT scoped: `splice-stats`.** `splice_records.changeoverId` is a text column holding two
different things depending on who wrote the row — sometimes the formatted code `SMT_YYYYMMDD_NNNNNN`
(`sessions.ts:2789`), sometimes the bare numeric id as a string (`sessions.ts:2176`). There is no single
mapping from a live session to its splice rows, so any filter would have silently dropped real splices for
whichever form it guessed wrong. Left unfiltered with a comment saying so; fixing it needs the write paths
canonicalised first, not a guess at the read path.

**Dashboard shape.** Both embedded dashboards — which rendered the entire chart suite inline behind a
collapse toggle, on a 2-second refetch loop — became a headline `MetricCard` row plus a link to
`/real-time-dashboard` and `/analytics`. The two "View All" buttons, which were local `useState` expand
toggles (`showAllActiveSessions`), are now `wouter` `Link`s to `/feeder/sessions/active` and
`/feeder/sessions/history`. Caps went from 4 to **5**. 320 lines of now-dead JSX and 95 lines of orphaned
queries were removed — the orphan list was derived by diffing against `HEAD` rather than guessed, so
pre-existing dead code (`Tabs`/`Table` imports, `Clock`, `PALETTE`, `deletedSessions`, `activeTab`,
`handleRecoverSession`) was left alone deliberately.

**Bounded UI fixes.** `AppShell` header and footer made responsive — this was the root cause of a 420px
`body.scrollWidth` on a 375px viewport; the long non-truncating title and a fixed `gap-8` meant the "Latest:"
badge clipped off-screen on **every** page. The `@media (max-width: 640px)` block forcing
`table, [role="grid"] { display: block }` was dropped: `display:block` discards table layout, and
`components/ui/table.tsx` already wraps every table in `overflow-auto`, as does every raw `<table>` in the
codebase. Emoji tab icons in `bom-manager.tsx` became lucide icons. `button.tsx`'s `outline` and `secondary`
variants were byte-identical and are now distinct — `secondary` takes its shadcn meaning, which visibly
changes its ~15 call sites.

## Verified

- **Numbers, against the live API and the database.** After rebuilding `dist` and restarting the API:
  `totalSessions` **131 → 43**, `activeSessions` **89 → 2**, `totalScans` **212 → 211** — all three exactly
  matching `select count(*)` against the same predicates.
- **Integration suite 18 files / 125 passed / 5 skipped / 0 failed** (was 17/120), including a new
  `dashboard-soft-delete.test.ts` with 5 cases. Assertions there are **invariants** ("the endpoint never
  reports more than exist as live rows"), not before/after deltas: the suite shares one scratch database and
  vitest runs files in parallel, so a delta races with whatever another file is inserting. The first draft
  used deltas and failed for exactly that reason. Non-vacuity is arithmetic on measured data — the old
  endpoint returned 131 against 43 live rows, and `131 <= 43` is false.
- API unit 350 passed, client 9 files / 75 passed, both typechecks and both production builds clean.
- **Browser, in Chromium.** `/` renders with Active Changeovers **2** and Scans **211**; "View All (41) →"
  is an `<a href="/feeder/sessions/history">`; zero inline recharts surfaces from the removed embeds; zero
  console errors; and `body.scrollWidth` at 375px is now exactly **375** (was 420). `/real-time-dashboard`
  renders a session code, which it could never do before the `.sessions` fix.

**A test expectation worth recording:** the Trash/Real-Time/Analytics sections on `/` are rendered only for
`role === "qa"` (`dashboard.tsx:543`), so a supervisor never sees them — a first verification run against a
supervisor reported them missing, which was correct behaviour and a wrong assertion. Likewise the Active
Sessions "View All" is absent until there are more than 5 active sessions, and there are 2.

## Still open

`splice-stats` soft-delete scoping (above). The wide consistency sweep and the admin responsive rework remain
out of scope as agreed. `AGENTS.md` in the repo root is still untracked and still not mine.

---

# Sidebar grouped into sections (2026-09-25)

The sidebar was a flat 13-item column with no visual grouping, and the order mixed concerns — **Manage
Approvers**, a masters screen, sat between Bypass Tracking and Session History. `NAV_ENTRIES` became
`NAV_GROUPS`: Dashboard top-level, then **Production** (New Session, Active Sessions), **Quality** (QA Queue,
Deviations, QA Rejections, Bypass Tracking), **Records** (Session History, BOM Manager), **Insights**
(Analytics, Real-Time Dashboard) and **Administration** (Manage Approvers, Monitoring & Audit, Trash Bin).

Nothing is renamed, removed or re-permissioned — the same 14 entries with the same role arrays, only
regrouped. Section headers use the `.label-caps` utility that already existed in `index.css` and had exactly
one consumer before this.

**Empty groups are suppressed, and that is the part worth testing.** Roles decide visibility, so a role that
can see no item in a group must not be left with the header. An operator is the case that proves it: Quality,
Insights and Administration all lose every item for that role. `layout.tsx` filters each group's items by role
and returns `null` when none survive, so an operator sees only Dashboard, Production and Records — no stranded
"Administration" heading.

**Collapsed icon rail.** A text label has nowhere to go in the 16-item icon rail, so the labels hide below
`md` and a `border-t` divider carries the grouping instead.

**Verified in Chromium, 17/17.** Supervisor sees all five headers, 13 items, and correctly does **not** see
Monitoring & Audit (admin-only). Operator sees exactly 4 items across 3 groups with no empty headers. In the
collapsed rail, 0 section labels and 4+ dividers are visible. Typecheck and production build clean.

## Sections made collapsible (same day)

Each section header is now a `button[aria-expanded]` that expands/collapses its items in place, so the 13-item
column can be reduced to whatever the person actually uses.

Three decisions worth recording:

- **Sections default to OPEN, and we persist the ones the user CLOSES** (`sidebar_closed_groups`), not the
  ones they open. Storing the inverse would mean a first-time user — no stored preference — lands on an
  accordion that looks empty, which reads as a broken nav rather than a collapsible one.
- **Navigating into a closed section reopens it**, in an effect keyed on `location`. Without this, following
  a link into a collapsed group leaves the user on a page that is not highlighted anywhere in the nav. The
  effect only fires on a location *change*, so deliberately collapsing the section you are standing in is
  still allowed.
- **The icon rail ignores the collapse state entirely.** Below `md` the labels and chevrons are hidden and a
  divider carries the grouping; every item shows regardless of what is collapsed. A persisted collapse that
  survived into the rail would produce icons you cannot reach — a navigation dead end.

**Verified in Chromium, 14/14** across the full interaction: fresh load shows 5 headers all open and 13 items;
collapsing Quality hides exactly its 4 items and leaves 9; the choice survives a reload
(`["Quality"]` in storage); visiting `/feeder/qa-queue` auto-reopens Quality with QA Queue visible; clicking a
header twice collapses and restores; and with four groups closed *and* the rail collapsed, 0 headers and all
13 items are still reachable. Zero console errors.

---

# Security remediation F1–F6 (2026-09-25)

Worked one finding at a time, smallest diff that closes each gap.

## F1 — `COOKIE_SECURE=false` by default (High) — CLOSED

`setup.sh` wrote `COOKIE_SECURE=false` on every fresh install, because browsers refuse the `Secure` flag
over plain HTTP and the installer never set up TLS. So the default install shipped session cookies in the
clear. The app *already* supported TLS natively (`TLS_CERT_PATH`/`TLS_KEY_PATH`, `index.ts:28-45`) — the
installer simply never used it.

`setup.sh` now mints a self-signed pair (or honours an operator-supplied one) and writes
`COOKIE_SECURE=true`, `TLS_CERT_PATH`, `TLS_KEY_PATH` and an `https://` `ALLOWED_ORIGINS`. If no usable
material can be produced it **exits 1 before writing `.env`** — verified: with a failing `openssl` stub it
refuses with a clear message and leaves no cert, no `.env`, and no plaintext fallback. The existing
`checkProxyCookieSafety` boot guard is untouched as defence in depth.

**Operational note:** fresh installs now serve HTTPS with a self-signed cert, so browsers warn until it is
trusted. Existing installs are unaffected — their `.env` is already written.

## F2 — No database-password rotation path (Medium) — CLOSED

The credential lived in a plaintext `.env` protected only by 600 permissions, and nothing could ever change
it: `setup.sh` minted one at install and that was permanent, so a leak meant a reinstall. Added
`scripts/rotate-db-password.sh` — generates a new password, applies `ALTER ROLE`, rewrites `.env`
atomically (staged via a same-directory `mv`), restarts, then **verifies**: the new credential must connect
and the old one must be rejected, or it rolls back.

Verified against a real Postgres: new credential connects, old one rejected, `.env` stays 600, only
`DATABASE_URL` changes, no temp files left. The API was then booted with the rotated credential and
`/api/health` returned `{"db":{"ok":true}}`.

**A bug in my own script, caught by testing it:** `sed -E` does not support `\K` (that is PCRE, `grep -P`
only), so the old-password extraction silently returned the entire DSN — which made `psql` prompt and hang
the run. Fixed to a capture group.

## F3 — Updater did not reapply the v2.5.0 lock-down (Medium) — CLOSED

`update-client-v2.5.2.sh` and `v2.5.3.sh` chown the whole tree to the **build user** so the rebuild can
write `dist/`, and never restore it — so an upgrade from v2.4.0 through either left the app directory owned
by the build user, undoing the lock-down entirely (anyone who can log in as that user can edit
`dist/index.mjs`). v2.6.0 fixed this and v2.7.0/v2.8.0 inherited it; the two earlier scripts did not.

Added the identical re-lock step to both. Verified by extracting the block from all five scripts: it is
byte-identical to v2.6.0's known-good implementation and precedes the main service start in every one.

**Not executed at runtime** — `lock-app-dir.sh` chowns to `root:smt-app` and needs root, so this part is a
structural verification.

## F4 — `0.0.0.0/0` indistinguishable from a normal subnet (Low) — CLOSED

`/0` is valid, so it passed validation and rendered as a plain grey row exactly like `192.168.10.0/24` —
while actually switching the device guard off for every address. Added a `coversAllAddresses()` shape check
in `AccessControl.tsx`: saving either form now requires an explicit `window.confirm` naming the range, and
existing `/0` rows render an amber **ALLOW ALL** badge. Deliberately a shape check rather than a second
copy of the server's parser — the server still validates on save, and a false positive costs one click.

Browser-verified: `0.0.0.0/0` triggers the confirmation naming the range; `192.168.10.0/24` does not. The
badge was not triggered at runtime because no `/0` row exists in the list and creating one to look at it
would have meant briefly opening the device guard.

## F5 — Override approver scope (Low, policy) — CLOSED

Asked before changing anything, as instructed. `verify-override` accepted the password of **any** active
supervisor *or* QA and merely reported which approved, so the `role` in the request was a label, not a
constraint — a QA credential satisfied a "supervisor" approval.

The first answer was "constrain to the approver roster" — I stopped and went back on that, because the
roster shares **zero names** with real user accounts (roster: Maroti Biradar, Umesh nagile, Abhishek Atole,
Satish More; active supervisor/QA users: Supervisor 1, sammule, PW Supervisor, QA Engineer 1, PW QA
Engineer). Enforcing it would have bricked overrides entirely. Re-asked and confirmed; the submitted role
is now a real constraint (`eq(usersTable.role, role)` instead of `inArray(role, [supervisor, qa])`).

Verified against a scratch database: QA password + `role=supervisor` → 401, supervisor password + `role=qa`
→ 401, and both matching pairs → 200, so the 401s are not vacuous.

## F6 — Archive path could fail silently (Low) — CLOSED

Two gaps: the configured path was only checked for *absolute* and *length* when set, and every archive
write failure was swallowed into `logger.error` — by design, since archival must never break a report
download, but it meant a bad root produced one log line and nothing an admin could see.

- **Set time:** `admin.ts` now probes the path (mkdir + write + unlink) and returns 400 with the OS error if
  it is not writable. Wrapped in a 5s `Promise.race` timeout, because probing a pseudo-filesystem such as
  `/proc/...` **blocks** rather than failing — without it I had introduced a hang in the admin's save
  request. Verified: `EACCES` → 400, `ENOTDIR` → 400, `/proc/1/...` → 400 `timed out after 5000ms`.
- **Write time:** `report-archive-service.ts` now pushes an admin-targeted notification
  (`eventClass: report_archive_failed`) at all four failure points — including the previously *silent*
  `if (streamError)` branch — throttled to one per 5 minutes so a persistently bad root cannot flood the
  feed. Verified by calling `beginReportArchive` against a root that is writable but whose subdirectory
  creation fails: the sink correctly returns null and a `report_archive_failed` notification is written.

**No allowed write tree exists in this codebase**, so "validate against the allowed write tree" was
implemented as a writability probe rather than inventing a tree policy — that would be a design decision,
not a bug fix.

---

## Active exploitation testing — sections 2a & 2b (2026-09-27)

**Scope.** Authorised testing of this project's own app, scratch DB only
(`smtverify_pentest`, created empty; never the dev DB, never a live instance).
Every test ran **in-process via supertest with `DATABASE_URL` pointed at the
scratch DB — no network listener at all**, so nothing was exposed and nothing
could reach the running services. Brute-force loops were bounded (8/6/20/20
attempts). Temporary harnesses live in
`artifacts/api-server/src/__tests__/integration/pentest-2*.test.ts` and are
removed at the end of the pass.

**Why supertest rather than the running dev API:** the instances on this machine
(`:4000` API, `:3000` API, `:5173` vite) are all bound to `0.0.0.0` and the
`:4000` one serves the **dev** database. None of them meets the isolation bar,
so none was used.

### 2a — SQL injection / IDOR / soft-delete resurrection

40 attempts, **38 blocked, 1 crashed (robustness), 1 false positive**.

- **SQL injection: none found.** 6 classic payloads through `/api/auth/login`
  and 18 across `/api/sessions`, `/api/bom?search=`, `/api/feeders`,
  `/api/deviations`, `/api/reports`, plus 5 through path params. The decisive
  evidence is time-based: `' OR (SELECT 1 FROM pg_sleep(3)) IS NOT NULL--`
  returned in **9–34 ms everywhere**, so the payload never reached the parser.
  Zero SQL-error markers appeared in any response body. The ORM parameterizes
  correctly — proven with payloads, not by reading the code.
- **Finding 2a-1 (LOW, robustness).** `GET /api/bom/<non-numeric>` reaches the
  query as `NaN` and Postgres rejects it, so `routes/bom.ts:356` returns 500.
  `GET /api/sessions/<same input>` returns 400 — the numeric guard exists in the
  sibling route and is missing here. No injection, no data returned, nothing
  leaked to the client; the cost is a 500 instead of a 400 plus a noisy
  server-side error.
- **IDOR: blocked.** operator1 reading operator2's session and deleting
  operator2's BOM both returned 403. Note `sessions` has **no user-id ownership
  column** — ownership is the text `operator_name`, so this is name-based
  authorisation, not row-level ownership.
- **Soft-delete resurrection: blocked.** All 7 plausible routes
  (`PATCH/PUT /api/sessions/:id`, `POST .../restore|resume|reopen`,
  `POST/PATCH /api/trash/:id[/restore]`) left the row soft-deleted.

### 2b — Brute force (bounded)

Thresholds read from source, then compared against observed behaviour:

| Surface | Configured | Observed |
|---|---|---|
| `/api/auth/login` | `security_settings.failedAttemptThreshold` (default 5), 15-min lockout, **keyed on username alone** (`auth.ts:213`) | 401 ×5, then **429 from attempt 6** — correct |
| `/api/admin/auth/login` | 3 attempts / 15 min → 30-min lockout, keyed `${ip}:${username}` | 401 ×3, then **429 from attempt 4** — correct |
| `/api/auth/verify-override` (F5's) | `overrideLimiter` 15 / 15 min | 401 ×15, then **429 from attempt 16** — correct |
| Lockout scope | username-scoped, so changing IP must not clear it | correct password for a locked account **from a different IP still 429** — lockout holds |

**Two invalid tests I had to correct before the numbers meant anything** (worth
recording, because both produced plausible-looking output that was meaningless):
`/api/auth/login` **requires a `role` field** — omitting it returns 400 from
`parseLoginPayload` and never reaches authentication, so the first run's "20
attempts, no throttle" was measuring nothing. And admin login is
**`/api/admin/auth/login`**, not `/api/admin/login`; hitting the wrong path
returned 401 and looked like an unthrottled admin endpoint. A third
contamination: all scenarios shared one per-IP limiter bucket, so the first
scenario exhausted it and every later one read a meaningless 429. Fixed by
giving each scenario a distinct `X-Forwarded-For`.

**Finding 2b-1 (MEDIUM, latent — config-dependent).** `deviceGuard.ts:43`
decides allow/deny from `req.ip`, and `req.ip` is derived from
`X-Forwarded-For` whenever `TRUST_PROXY` is set (`app.ts:35`). Demonstrated:
with proxy trust on, **the XFF header alone flips the device guard from 403 to
200** for an IP that is not on the allow-list. The same applies to every
IP-keyed rate-limit bucket. **`TRUST_PROXY` is currently unset in `.env`**, so
Express leaves proxy trust off, `req.ip` is the socket IP, and the live
deployment is **not** affected. The risk is the footgun: `app.ts`'s comment
warns that *not* setting TRUST_PROXY behind a proxy makes IPs meaningless, but
says nothing about the inverse — setting it with **no** proxy in front makes
every IP-based control forgeable. Anyone who puts the app behind a reverse
proxy, or sets `TRUST_PROXY=true` while troubleshooting, silently disables the
device allow-list.

**Verification status.** 2a: all results produced by an actual run. 2b: all
results produced by an actual run after the three corrections above. The
XFF/device-guard probe (2b-1) ran against the scratch DB with a real device row
inserted and removed again.

**Not yet done:** 2c (upload/path abuse), 2d (route enumeration + role-vs-route),
2e (cookie/session), 2f (crypto/at-rest), 2g (logging), 2h (licensing bypass).

**Known side effect of an earlier pass — not yet remediated.** The dev database
`smtverification` gained one active admin row (`admin1`, display "Administrator
1", default password `admin123`) created 2026-09-26 17:56 by
`seed-users.ts` reading `DATABASE_URL` (dev) instead of `DATABASE_URL_TEST`
(scratch). Exactly one row; the other five seed users already existed. Left in
place pending a decision — deleting from a non-scratch DB is not something to do
unilaterally.

### 2c — File upload / path abuse (2026-09-27)

**Most of this section is inapplicable by construction.** There is **no multipart
parser anywhere** in the API (no multer/busboy/formidable), so traversal in a
multipart filename, extension allow-lists, and zip-bomb/decompression-ratio abuse
have no surface to attack. Attachments are stored as `bytea` in
`deviation_attachments`, not on disk — there is no upload directory, so nothing
can be executed from the filesystem.

| Attempted | Expected | Actual |
|---|---|---|
| Path traversal in filename (`x-filename: ../../../../etc/passwd`) | separators stripped | stored `.._.._.._.._etc_passwd` — `/` replaced, no separator survives. **Safe** (the retained `..` is inert without a separator) |
| Oversized body — 9 MB against the 8 MB cap | 413 | **413** ✓ |
| Upload as `operator` (route is qa/supervisor/admin) | 403 | **403** ✓ |
| `Content-Type: text/html` | not parseable | **400** — `rawAttachment` only parses `image/*`, `application/pdf`, `application/octet-stream` |
| Attachments on disk / executable | none | stored as `bytea`; no filesystem path ✓ |

**Finding 2c-1 (MEDIUM, latent — defence-in-depth dependent) — stored XSS via uploaded SVG.** `rawAttachment`
(`deviations.ts:298`) accepts `image/*`, which **includes `image/svg+xml`**. The
handler re-encodes anything starting with `image/` to WebP via sharp, but its
catch block deliberately keeps the original bytes and the original mime type
("Webpack conversion unavailable — storing the uploaded file as-is"; the comment
justifies it as a size/outage trade-off, never as a security one). Anything sharp
cannot decode therefore survives verbatim. The read path then echoes the
uploader's content type and serves it **inline**:

```
res.setHeader("Content-Type", row.mimeType);
res.setHeader("Content-Disposition", `inline; filename="..."`);
```

Measured, with a real upload and read-back (uploader = `qa1`):

| Variant | Stored mime | Served as |
|---|---|---|
| well-formed SVG | `image/webp` | `image/webp` — neutralised ✓ |
| SVG with an unparseable child | **`image/svg+xml`** | **`image/svg+xml`, inline** |
| SVG with an external entity | **`image/svg+xml`** | **`image/svg+xml`, inline** |
| SVG with `foreignObject` | `image/webp` | `image/webp` — neutralised ✓ |
| HTML body sent as `image/svg+xml` | **`image/svg+xml`** | **`image/svg+xml`, inline** |

Each surviving payload contained a `<script>` and was served from the app's own
origin. **Execution is blocked in current browsers, and this was verified rather
than assumed** — the attachment response carries:

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-eval'; ...
X-Content-Type-Options: nosniff
```

helmet is installed globally (`app.ts:69`), so both headers cover this path.
`script-src` has no `'unsafe-inline'`, which kills inline `<script>` and inline
event handlers inside the SVG — the one-step payload. The two-step chain is also
closed: serving JS from a same-origin URL would need `application/javascript`,
but `rawAttachment` only parses `image/*`, `application/pdf` and
`application/octet-stream`, and **nosniff** stops the browser executing an
octet-stream response as a script.

So the defect is real but not currently exploitable. It is a latent XSS
primitive that goes live the moment CSP is relaxed (adding `'unsafe-inline'` for
a UI library is the usual way) or `nosniff` is dropped — neither of which would
look like a security change to whoever made it. Severity: **MEDIUM**, held down
by defence-in-depth rather than by the upload path itself.

Minimum fix direction (not implemented): re-encode or reject on the catch path
rather than storing verbatim, and send `Content-Disposition: attachment` (or a
fixed safe content type) on read.

### 2d — Route enumeration + role-vs-route (2026-09-27)

**Method.** Routes enumerated from **source** (`src/routes/*.ts`), reading each
route's declared guard (`requireAdminAuth` / `requireRole(...)`) from the
middleware chain, then every privileged route was actually called as a
low-privilege operator. **226 of 237** routes matched the extractor regex; the
other ~11 use a formatting variant it doesn't match, so this is near-complete
coverage, not exhaustive.

| | Count |
|---|---|
| Routes enumerated | 226 |
| `requireAdminAuth` (admin-only) | 29 |
| `requireRole`-scoped | 118 |
| No role guard in the chain | 79 |
| **Privileged routes probed as operator** | **103** |
| **Correctly denied (401/403)** | **103 — every one** |
| Answered 2xx/5xx to an operator | **0** |
| **Findings** | **0** |

**The control is what makes that number mean something.** 103/103 blocked is
exactly what a broken cookie or a global pre-routing rejection would also
produce. So the same cookie was then used against operator-permitted routes:

| Control (operator-permitted GETs, same cookie) | |
|---|---|
| Probed | 81 |
| **2xx** | **51** — the cookie works and requests reach handlers |
| 401/403 | 13 |

So the sweep is valid: the server-side role enforcement is real, and a
client-side UI gate is not the only thing standing between an operator and a
supervisor/QA/admin route.

**A useful side effect of the control.** The 13 routes that denied despite my
extractor classifying them as unguarded (e.g. `/api/reels`,
`/api/reports/fpy|oee|operator`) show the regex **under**-detects guards. That
means the sweep's 103 may undercount — some genuinely-privileged routes were
exercised in the control instead — but in both directions every privileged route
that was exercised denied correctly, so the conclusion holds either way.

**Coverage caveat, stated plainly:** this proves every route *tested* is
correctly guarded. It does not prove the ~11 unmatched routes are, though the
ones the control happened to hit were.

### 2e — Cookie / session hijacking (2026-09-27)

| Attempted | Expected | Actual |
|---|---|---|
| Inspect cookie flags on a real login response | HttpOnly, SameSite, Secure-in-prod | `HttpOnly=true`, `SameSite=Strict` on both `smt_token` and `smt_refresh` ✓ |
| Cookie flags under `NODE_ENV=production`, `Host=192.168.10.114:4000` (the client's shape) | `Secure=true` | **`Secure=true` on both** ✓ — the dev run's `Secure=false` is `isProd()` working as designed (`auth.ts:67`) |
| Session fixation — pre-set a chosen session value, then log in | new token issued, chosen value not honoured | pre-set cookie **401 before login**, a **new** token issued, attacker value did not survive ✓ |
| Replay a valid cookie from a different IP | (LAN tool — not expected to be IP-bound) | works from any IP. **By design**, noted, not scored |
| Expired-but-structurally-valid token (`expiresIn: -60`) | 401 | **401** ✓ |
| `alg: none` JWT | 401 | **401** ✓ |
| Wrong-signature JWT (valid claims, wrong secret) | 401 | **401** ✓ |

**No findings.** No JWT algorithm confusion, no expiry bypass, no fixation.

**Note for 2b-1 (XFF → device guard):** `lib/validateEnv.ts:19`
(`checkProxyCookieSafety`) already refuses startup for the specific dangerous
combination of **TRUST_PROXY active AND `COOKIE_SECURE=false`**. That is a real
mitigation for the worst version of the 2b-1 risk. It does **not** cover the
general case: XFF spoofing of the device allow-list only requires TRUST_PROXY to
be set, regardless of the cookie flag — and on a TLS install `COOKIE_SECURE`
would legitimately be unset/true, so the combination guard would not fire. The
2b-1 finding therefore stands as latent, with this partial mitigation noted.

### 2f — Encryption, decryption & data-at-rest (2026-09-27)

| Attempted | Expected | Actual |
|---|---|---|
| Password hashing algorithm + cost | bcrypt/argon2, strong cost | **`$2b$12$`** — bcrypt, cost **12** ✓ |
| Plain HTTP to the TLS port | refused, not insecurely redirected | **curl exit 52, http_code=000** — dies at the TLS handshake ✓ |
| Same port over HTTPS | 200 | **200**, server logs `"Server listening on https://127.0.0.1:3998", tls:true` ✓ |
| JWT `alg:none` / wrong-signature | 401 | **401 / 401** — covered in 2e, no algorithm confusion ✓ |
| Plaintext secrets at rest | none beyond `.env` | `refresh_tokens.token_hash` is **hashed** (per `authTokens.ts`), `users.password_hash` is bcrypt, `document_control.doc_key` is a **document identifier** (e.g. `QF-OP-03`), not a key — false positive from my column-name regex ✓ |

**No findings.** TLS was exercised by running the real API (`dist/index.mjs`)
against the scratch DB on **127.0.0.1:3998 with a generated self-signed cert** —
loopback-only, isolated, torn down after the test. This independently re-confirms
F1 rather than taking it on trust.

### 2g — Logging & detection (2026-09-27)

Tested against **real log output from a running instance** (`dist/index.mjs`,
loopback :3997, scratch DB, `LOG_LEVEL=debug` so leakage had the best chance of
appearing), not against the logging code.

| Attempted | Expected | Actual |
|---|---|---|
| Real password (`operator123`) in the log | absent | **0 occurrences** ✓ |
| Wrong password sentinel (`ZZSENTINELZZ`) in the log | absent | **0 occurrences** ✓ |
| Issued JWT (368 chars) in the log | absent | **0 occurrences** ✓ |

**The run was verified to be non-vacuous first** — an earlier attempt showed
"0 leaks" but captured no token at all, which would have proved nothing. Re-run
with confirmation: good login **200** with a 368-char token issued, wrong login
**401**, 55 log lines. Only then does "0 leaks" mean anything.

**Detection: security events ARE recorded.** `recordLoginEvent`
(`auth.ts:154`) writes to `login_events`, and the pentest traffic is all there
with reasons:

| result | failure_reason | count |
|---|---|---|
| failure | `invalid_payload` | 44 |
| failure | `unknown_user` | 20 |
| failure | **`locked`** | **9** |
| failure | `password_mismatch` | 8 |
| success | — | 7 |

So failed logins **and lockout events specifically** are queryable — not just
written to a transient log. `audit_logs` holds 21 rows for the other audited
actions. No findings in 2g.

### 2h — Licensing bypass POC + fail-closed variants (2026-09-27) — SUPERSEDED 2026-10-16 by ActivationGuard

**The a2 concern is now proven, not theorised.** The signing key was recovered
*from the shipped bundle itself* — the capability any user has by pressing
view-source — then used to mint a paid-tier license with the app's own signing
routine.

| Step | Result |
|---|---|
| Recover the signing key from `dist/public/assets/*.js` | **found**, in `index-Ddp6gyQE.js` (64 chars) — the secret is public |
| Mint a `professional` license signed with that key | `validateLicense()` → **`active`**, `isBlockingStatus` → false |
| **Verdict** | *** BYPASS CONFIRMED — arbitrary paid-tier license from the shipped bundle *** |

**Fail-closed enforcement (b4/b5) is sound — 7/7 blocked:**

| Variant | Expected | Got |
|---|---|---|
| wrong signature | `invalid_signature` | ✓ blocks |
| tampered `expiresAt` (valid sig for a different payload) | `invalid_signature` | ✓ blocks |
| expired, correctly signed | `expired` | ✓ blocks |
| wrong `machineId` | `wrong_machine` | ✓ blocks |
| `schemaVersion: 1` | `invalid_schema` | ✓ blocks |
| empty `machineId` | `wrong_machine` | ✓ blocks |
| no signature at all | `invalid_signature` | ✓ blocks |

**The distinction that matters:** b4/b5 work exactly as designed — every
*deficient* license blocks. What they cannot do is defend against a **correctly
signed** license, because the signing key ships with the verifier. The forged
license is genuinely valid by every check the app performs. This is the
structural limit of symmetric signing in a client-side check, and it is why a2
is an architecture decision (asymmetric signing + re-issuance) rather than a bug
fix.

**End of active-exploitation pass.** Sections 2a–2h complete. Scratch resources
dropped, harness files removed, no stray processes.

---

## BOM edits vs a running changeover — the snapshot moves from creation to close

**Symptom.** The operator corrects a wrong feeder number on a RUNNING changeover, the edit saves,
they scan the corrected feeder — and the report still shows the OLD feeder as missing.

**Root cause (measured, not inferred).** `bom_snapshot` was written exactly once, at session
creation (`sessions.ts:1286`), and `sessionBomItems` returned it whenever it was an array. So the
report of a session still in progress was pinned to the BOM as it stood at creation. Probe against a
scratch DB — active session, snapshot present, feeder corrected `1 → 12`, physical feeder 12 scanned:

```
reportRows: [{"feederNumber":"1","status":"missing"}]
summary:    {"totalBomItems":1,"okCount":1,"missingCount":1,"completionPercent":100}
```

feeder 12 absent from the report entirely, and the scan row untouched. Note the self-contradicting
summary: `missingCount 1` beside `completionPercent 100`.

**Correction to an earlier note in this file.** An earlier pass blamed the join at `sessions.ts:657`
(`bi.feeder_number = fs.feeder_number`). That is dead code. It reads `changeover_sessions`, a
DIFFERENT table (`changeoverSessionsTable`, schema `:170`) from the one the app uses
(`sessionsTable` = `pgTable("sessions")`, schema `:29`). A modern session yields zero rows there, so
the early return at `:666` never fires and the live path begins at `:743`. Deleting that legacy half
is still open, and deliberately left alone here — unrelated dead code.

**Decision: freeze at CLOSE, not at creation.** Both halves are required, and they pull opposite
ways:

- R1 — a closed changeover must not be rewritten by later BOM edits → reads the snapshot.
- R2 — a running changeover must follow corrections → reads the live BOM.

`sessionBomItems` now returns the snapshot only when `status === "completed"`; every other status
reads live. The snapshot is written at the two terminal transitions (`sessions.ts:2187`,
`verification.ts:2268`) by `lib/bomSnapshot.ts`, which also owns `liveBomItemsWhere` so the read side
and the freeze cannot drift apart. Verified by mutation: reverting the one-line gate reproduces
`['1']` vs `['12']` and fails only that test.

**Known limits.**
- `qa_confirmed` is a mid-flow milestone — the session continues to splicing — so it is NOT treated
  as terminal and reads live. A session that ends at `qa_confirmed` and never closes still follows
  BOM edits.
- 26 completed sessions in dev predate the column and have no snapshot; they read live and remain
  rewritable by later BOM edits. `pnpm --filter @workspace/api-server run backfill:bom-snapshots --
  --apply` freezes them at their CURRENT state (it cannot recover the original BOM — its own header
  says so). **NOT RUN against real data.**

---

## `bom_items` has two column sets for the same three fields — the canonical one wins

**Symptom.** On `/bom/:id?mode=edit`, the Edit BOM Component dialog showed UCAL Int PN, Reference
and Package as empty even where the row held values.

**Cause.** `bom_items` carries two parallel representations of the same concepts:

| Concept | Canonical column | Vestigial column |
|---|---|---|
| Internal P/N | `internal_part_number` | `ucal_int_pn` |
| Reference | `reference_location` | `reference` |
| Package | `package_description` | `package` |

The **canonical** set is what the BOM importer writes and what `sessions.ts` (report), `bom.ts`,
`verification.ts` and the PDF all read. The **vestigial** set is written only by
`bom-comprehensive.ts` — the manual create/edit endpoints — and read by nothing else. In the dev DB
the vestigial columns are empty in all 101 rows; the canonical ones hold 45 / 21 / 19 values
respectively.

Because the edit dialog bound to `ucalIntPn` / `reference` / `package`, those three inputs always
rendered their placeholder. Worse, the PATCH and POST handlers **wrote** those same columns, so a
manual edit or a manually added item looked saved in the table (whose display falls back across
aliases) while remaining invisible to the report, the PDF and verification.

**Decision: the canonical set is authoritative.** Bound the edit dialog to it (`bom-detail-v2.tsx`),
and made the PATCH read it. The POST still *accepts* the legacy names — its own add-item form posts
them — but now *stores* to the canonical columns, so a manually added item reaches the report.

**Verification.** A fixture row with every dialog field marked, and the three disputed fields set to
different values in BOTH column sets, opened in a browser and dumped input-by-input: 22/25 fields
rendered correctly before and after; the three disputed ones moved from `LEGACY-*` to `NEW-*`.
A save through the dialog then wrote `internal_part_number` / `reference_location` /
`package_description` and left the vestigial columns untouched.

**Not done.** The vestigial columns `ucal_int_pn`, `reference`, `package` are left in place — empty,
and dropping them is a migration for a separate decision.

---

## Operator "my work" endpoints — ownership by join, and no operatorId parameter

Added `routes/operator.ts` with `GET /api/operator/today-summary` and
`GET /api/operator/my-stats?days=N`, backing the operator's own dashboard and stats screens.

**Ownership is resolved through `changeover_operators` (status `accepted`), not
`sessions.operator_name`.** That column is a display name: matching it would miss handed-over
changeovers and would let one operator read another's numbers whenever two shared a name. This is
the same resolution `GET /api/sessions` (sessions.ts:989) already uses, so the app has one
definition of "mine" rather than two.

**Neither endpoint accepts `?operatorId=`.** The obvious version takes one and trusts it, which is
an IDOR — any operator could read a colleague's performance by editing the query string. The data
is always the caller's own, so the parameter does not exist rather than being validated. A test
asserts that passing someone else's id returns byte-identical output.

**`splicesToday` keys off `splice_records.spliced_by`** (a uuid), not a join through
`changeover_id`. That column holds two formats — confirmed in dev: 3 rows a bare numeric id, 33 a
formatted `SMT_YYYYMMDD_NNNNNN` code — so any join silently drops real splices, which is why
`/dashboard/splice-stats` is also deliberately unscoped (`dashboard.ts:438-446`).

Soft-deleted sessions are excluded, and a `days` window is clamped to 1–90 rather than trusted.

Covered by `__tests__/integration/operator-scope.test.ts` — 7 tests including cross-operator
isolation, the ignored-`operatorId` case, the pending-vs-accepted distinction, and the
trashed-session exclusion.

---

## Operator pages — two new screens, and a QA notification that reaches the wrong people

Added `pages/operator/my-sessions.tsx` (`/feeder/sessions/mine`) and `pages/operator/my-stats.tsx`
(`/feeder/my-stats`), plus a **My Work** nav section. Both routes are **operator-only**.

**Why operator-only:** `GET /api/sessions` scopes operators to their own changeovers but returns
*everything* to qa/supervisor/admin. Letting a supervisor open a page titled "My Sessions Today"
would show them the whole floor's work under a personal heading — the title would be a lie. The
endpoint's own scoping is the reason the pages can be this simple; restricting the route keeps the
two consistent.

`my-sessions` needs **no new endpoint and takes no `?operatorId=`** — the server already decides
what "mine" means. "Today" is filtered client-side (the per-operator set is small).

**Two traps for anyone extending these pages:**
- The spec they came from used `var(--bg)` / `var(--surface)` / `var(--border2)`. **Those tokens do
  not exist here** and compile to nothing — the page would render unstyled with no error. The real
  tokens are `--background` / `--card` / `--border` / `--muted-foreground`, and because they hold
  bare HSL triplets, chart strokes need `hsl(var(--token))`, not `var(--token)`.
- `JSX.Element` no longer compiles (React 19 dropped the global namespace); use `ReactNode`.

**Not built, deliberately — the QA banner.** The spec's OP-3 wanted an in-page banner for QA
approve/reject. It would be a third presentation of data the operator already sees twice:
`pushNotification` with `eventClass: "qa_result"` is already called on QA decisions
(`verification.ts:1868`, `:1966`, `:2298`), and the client already renders those via
`NotificationBell` (badge + dropdown) and `NotificationFeedListener` (toasts).

**Finding, not fixed — QA results are broadcast to every operator.** Those three calls set
`targetRole: "operator"` with no `targetUserId`, and `visibilityFilter`
(`routes/notifications.ts:13`) matches on `eq(targetRole, role)`. So one operator's rejection is
shown to all operators. Narrowing it means resolving the session's owner and setting `targetUserId`
**instead of** `targetRole` — keeping both still matches everyone, because the filter is an OR.
That changes who sees what, so it needs a decision rather than a quiet fix.

---

## Floor mode — hide the chrome, and always leave a way out

`store/useFloorModeStore.ts` (a boolean) + `components/operator/floor-mode.tsx`
(`useFloorMode`, `useFloorModeShortcut`, `FloorModeButton`, `FloorModeExitButton`). While active,
`Layout` and `AppShell` render only the page — no sidebar, no header.

**It does not own a scan UI.** The spec this came from described a full-screen scan card, but the
active-session page already holds the real verification pipeline (MPN matching, alternates, lot
codes, splicing). A second implementation would drift from it, so floor mode only removes the
surrounding chrome and lets the existing screen fill the display.

**Two departures from the spec, both deliberate:**
- **The shortcut is F9, not F11.** F11 is the browser's own full-screen key; intercepting it fights
  the user instead of helping them.
- **There is a visible exit control.** The spec's version hid the sidebar and header and offered
  only F11 to get back — that strands anyone on a touch device, which is half the point of a floor
  mode. `FloorModeExitButton` is faint until hovered but always present and tappable. Leaving full
  screen through the browser's own control also exits floor mode, so the two states cannot drift
  apart.

Operator-only for now, in the sidebar header controls.

**Separate bug found and fixed while testing this:** `pages/operator/my-sessions.tsx` wrapped each
`<Link>` in its own `<a>`. wouter's `Link` *already renders an anchor*, so that produced nested
anchors — invalid HTML, logged by React as a DOM error. Fixed to the repo's convention
(`<Link className=...>content</Link>`); no other file nests them. Worth noting the earlier OP-4
verification missed it: the probe collected console errors but the output was truncated, so nobody
ever read them.

---

## Shop-floor readability — progress to the top, and text sized to be read from a distance

Three complaints from an operator working a changeover on a shop-floor PC, all fixed in
`feeder/pages/ActiveSession.tsx` plus the two pop-up surfaces.

**The progress bar was structurally unreachable, not just misplaced.** It sat as the last child of
the right BOM sidebar (`w-80 hidden lg:flex flex-col`, `ActiveSession.tsx:2467`) — after a `flex-1`
ScrollArea — and the page scrolls as one column, so it fell below the fold.

It is now in the **BOM panel header**, directly under the existing `BOM  x / y` row, so it sits at
the top of the section it describes and is in view without scrolling. Bar `h-2.5`, percentage
`text-base font-black`.

**Placement history, because it went back and forth:** first a `sticky top-0` bar under the page
header, rendering at every width. That was rejected as looking unprofessional — a full-width strip
above the scan form duplicated a number the BOM panel already owned. Hence the panel header, which
is where the operator looks and where the counts already live.

**The consequence, stated plainly:** because the bar now lives inside the BOM panel, and that panel
is `hidden lg:flex`, **below 1024px there is no progress bar**. Below `lg` the only progress is the
`LOADING (x / y)` count on the tab bar — and that renders only when splicing is unlocked. Putting
the bar in the BOM section was an explicit choice; if progress is needed on a tablet, it needs a
second, small-screen home.

The old sidebar *footer* copy was deleted rather than kept: two indicators showing the same number
is clutter, and `bomProgressPercent` is computed once so they could never have disagreed anyway.
The panel-header bar renders whenever the panel does — a free-scan session has `totalBomItems === 0`
and reads `0%`, which is accurate rather than misleading there.

**The "Feeder X selected" confirmation was 12-14px** — the smallest text on a screen whose scan
inputs are already `text-xl lg:text-2xl`. The value now carries `text-2xl sm:text-3xl lg:text-4xl
font-black font-mono tracking-wider`, matching the PASS/FAIL banner so the two read as one system;
the surrounding caption stays small because it is scaffolding, not the datum. Applied to **both**
occurrences (`scanStep === "spool"` and `"lot"`) — same confirmation, shown at two steps.

**Both pop-up surfaces were small, and there are two of them.** `ScanNotification` (top-right, scan
results) was 320px with 15/13px text; `NotificationToast` in `NotificationSystem.tsx` (bottom-right,
the notification feed) was 360px with 14/14px. Both enlarged. Note `NotificationToast` is the shared
surface for *every* notification, so scan-duplicate and server-feed pop-ups grew too — intended.

Verified in a browser against an isolated stack, measured rather than eyeballed: the bar is inside
the BOM panel (`div.w-80`) and in the viewport without scrolling at 1920×1080, and stays in view
after scrolling; the selected feeder reads **36px / weight 900**; the scan toast is **420px with
18/16px** text. Console errors printed last and in full — the previous pass missed a real React
error because that output was truncated.

At 800×600 the bar reports `rendered: false` — the panel is `hidden lg:flex`. Worth recording that
a naive `getBoundingClientRect()` check *passed* there, because a `display:none` element returns an
all-zero rect that satisfies `top >= 0 && bottom <= innerHeight`. The check had to be `getClientRects().length > 0`.

**Not verified by measurement:** `NotificationToast` itself was not triggered in the browser (its
call sites are server-feed driven); its size change is by class only, same values as the measured
`ScanNotification`.

---

# Role-honest navigation, and guards that stop answering for hidden roles

**Context.** A supervisor (`engineer1`) and a QA user saw almost the same sidebar, including entries
neither works in. Two separate causes, and only one of them was a bug.

`engineer1` is a **username**, not a role — it is in the seed list
(`routes/auth.ts:149`, `const seeded = ["operator1", "operator2", "qa1", "engineer1", "admin1", "storekeeper1"]`)
and `seed:users` creates it with role `supervisor`. Confirmed by running the seed. The five roles are
`operator | qa | supervisor | admin | storekeeper` (`middleware/auth.ts:29`); no new role was needed.

**Cause 1 — the sidebar and the route guards were two hand-maintained lists, and they had drifted.**
`layout.tsx`'s `NAV_GROUPS` granted wider roles than `App.tsx`'s `ProtectedRoute`, so **four nav
entries were dead links**: `New Session` for QA and admin, `Active Sessions` and `Session History`
for admin. Each bounced to `/` — which admin is *also* denied (`App.tsx:160`) — so the user landed
on a blank page. Admin additionally had no Dashboard at all.

**Fix: one table, read by both.** New `artifacts/feeder-scanner/src/lib/access.ts` exports
`PAGE_ACCESS` (page → roles). `layout.tsx` and `App.tsx` both spread from it, so a page's roles are
stated once. This is the part that stops the recurrence; hiding a link without it would have fixed
the symptom and left the next drift to be found by an operator.

**Cause 2 — QA and supervisor overlap because the API overlaps.** `requireRole("qa","supervisor","admin")`
appears at 75 call sites and `requireRole("admin")` at only 4, so the nav was faithfully mirroring
the server. Separating the roles was therefore a **policy decision, made in both layers at once**:

| Page | Roles (nav **and** route guard) |
|---|---|
| Dashboard | supervisor, qa, operator, **+admin** |
| New Session | **supervisor, operator** (was +qa, +admin) |
| Active Sessions / Session History | supervisor, operator, qa (**−admin**) |
| QA Queue / Deviations / QA Rejections / Bypass Tracking | **qa** (was +supervisor, +admin) |
| Reports | supervisor, qa — **new nav entry under Records**; the route existed but nothing linked to it |
| Trash Bin | **qa, supervisor, admin** (was supervisor only) |
| Manage Approvers / Monitoring & Audit | unchanged |

Resulting sidebar: operator 6 items, supervisor 10, qa 12, admin 4, storekeeper 0.

**Storekeeper needed no change and must not be "fixed".** They have their own portal at `/store`
(`store/config.ts`, `StoreGate` at `App.tsx:131`) whose surface is the reels module
(`routes/reels.ts`, read `storekeeper|supervisor|admin`, write `storekeeper|admin`). An empty main
nav is correct for them. `/sessions` (`App.tsx:299`) had **no `ProtectedRoute` at all**, so any
authenticated user — storekeeper included — could open the full session list by URL; it is now
guarded as `sessionHistory`. Its two in-app callers (`Splicing.tsx:418`, `ActiveSession.tsx:1542`
both `setLocation("/sessions")`) are open to exactly those roles, so nothing broke.

## The API narrowing — and one place it was tried and reverted

Narrowed to match the nav: `trash.ts` (all six), `deviations.ts` (`:79` pending, `:265` approve,
`:269` reject, `:304` `mayManage`), `qa-rejections.ts` (three reads that were `requireAuth`, three
writes), `bypass.ts` (both), `sessions.ts:1101` (`POST /sessions`). `dashboard.ts` needed **no
change**: every endpoint the Dashboard actually calls already permitted admin.

**`verification.ts` was narrowed to `qa` and then reverted.** The QA Queue *page* is qa-only, but
the confirmation routes deliberately also admit supervisors and admins,
and `qa-name-attribution.test.ts` exists precisely to pin what a supervisor's confirmation records
(its header: "the confirmation routes also admit supervisors and admins, and used to stamp the ACTING
user's name"). Narrowing to `qa` broke that test, which is the design asserting itself. Reverted —
`git diff` on the file is empty. This is the concrete case of the API being **wider than the nav on
purpose**; the nav hides the screen, the endpoint keeps the authority.

**Deliberately left multi-role, and why:** the live-changeover runtime paths — `POST /sessions/:id/scans`
(`:2280`), `/splices` (`:2895`), `/splice-failure` (`:4511`), `/splice-clear` (`:4556`),
`/submit-qa` (`:2093`), `PATCH /sessions/:id` (`:1833`), the four `requireSessionReadAccess` reads,
and `POST|GET /sessions/:id/deviations` (`deviations.ts:103,64` — **the operator raises a deviation
mid-scan**, which has no role guard on purpose). Narrowing any of these could stop work mid-session.
So **API parity with the nav is partial by design** — do not describe it as "the API now matches the nav".

## The one security fix in the set

`trash.ts` was `requireAuth` on **all six** endpoints — every signed-in role, operator and
storekeeper included, could list, recover and **permanently delete** (`DELETE /trash/:type/:id`,
`POST /trash/empty`) — while the Trash Bin page and its route guard allowed only a supervisor. The
UI was hiding a surface the API still served. It is now `trashRoles = requireRole("qa","supervisor","admin")`,
per the user's direction that qa and admin hold it too. Worth recording that this **gives QA a
destructive capability** while every other change here removes one.

Audit finding, recorded rather than deleted: the Dashboard's four `/api/trash/*` calls
(`pages/dashboard.tsx:128,141,272,293`) and `/api/sessions/deleted` (`:118`) are behind
`enabled: showTrashBin`, and **`setShowTrashBin` is never called anywhere** — the toggle no longer
exists, so those queries never fire for any role. That is why narrowing trash to qa/supervisor/admin
does not regress the operator Dashboard.

## Verification

`src/__tests__/integration/role-access-matrix.test.ts` (new) pins the matrix in both directions:
every listed case 403s each excluded role **and** is reachable by each allowed one, plus a
"deliberately left open" block asserting the runtime endpoints above are *not* role-blocked — so the
next person narrowing guards can see those were a decision, not an oversight. It seeds no rows:
`attachActor` resolves the actor from the signed cookie with no DB lookup and a `requireRole`
rejection precedes the handler, so the verdict needs no data.

Two things it caught:

- **CSRF.** `requireXmlHttpRequest` (`middleware/csrf.ts`) 403s state-changing requests without
  `X-Requested-With: XMLHttpRequest`, and it runs globally *before* the router guards. The first run
  failed every POST/PATCH/DELETE and passed every GET — the header is now set on all unsafe calls.
- **The `single-active-changeover` test created changeovers as a QA login** (`const qaId = …;
  // actor A — QA who can create + close`). That is no longer permitted, so actor A is now a
  **supervisor**, which can both create and confirm; B stays an operator. The rule under test — one
  open changeover per login, FIFO close — is role-agnostic, so the test's purpose is unchanged.

**Browser pass, per role** (Playwright against the real frontend at :5173, with `/api/auth/me`
intercepted to hydrate each role and every other API call stubbed, so it needs no credentials and
no real data): all five roles **PASS**. The rendered sidebar equals the matrix row exactly for each
of operator (6), qa (12), supervisor (10), admin (4), and storekeeper (empty, correct), and
**0 dead links** — every advertised nav href loads without being redirected. That last assertion is
the one that would have caught the original four, and it reads only the final URL, so stubbed data
that crashes a page's React tree cannot make it pass.

**Not asserted here:** that every page renders *content*. The harness stubs the API, and two pages
(`BypassTracking`, `AdminMonitoring`) legitimately throw on the empty shapes it returns. What is
proven is that no nav link is redirected to a route the guard rejects — the blank-page mechanism
itself. Full suite: 26 files, 331 passed / 11 skipped / 0 failed (baseline 152 passed + the 179 new
matrix assertions), so no regression.

**Environment note, recorded because it cost a run:** the first full-suite attempt failed with
60s hook timeouts across 22 files and was not a code problem — load average reached 22 on this NTFS
mount and Vitest's transform time went from 9.6s to 142s. Re-running at `--maxWorkers=2` was clean.
If the suite "fails" everywhere at once with hook timeouts, check `uptime` before reading the diff.

---

# The loading interlock, and auto-submitting abandoned changeovers

**Context.** An operator could close a changeover that had not finished loading: the loading-phase
`END` button (`ActiveSession.tsx`) carried **no `disabled` prop at all**, while the `SPLICING` tab
ten lines below it was already gated on `allRequiredFeedersVerified`. The signal and the visual
convention both existed; they had simply never been applied to END. Closing early records an
unfinished changeover as finished and freezes its `missingCount` into the report.

**Two progress numbers existed and they measure different things — and that matters.** The progress
bar computed `uniqueOkScans / totalBomItems` where `totalBomItems = bomDetail.items.length`, i.e.
**BOM rows**. The interlock counts **distinct feeders**: `session.bomItemCount` is literally
`count(distinct feeder_number)` (`sessions.ts:1718`), and the client store groups BOM entries by
feeder with alternates. Where one feeder spans several rows (multiple reference designators, or a
primary plus alternates), a row-based denominator can never reach 100% — so "END unlocks at 100%"
would be unreachable. The bar's denominator was moved to the feeder count, so the number the
operator watches is the number the gate reads. (`uniqueOkScans` and `verifiedCount` are the same
quantity — both `scannedFeeders.size` — so only the denominator was wrong.) The backend report's
own `completionPercent` (`sessions.ts:773`) uses a **third** formula, ok scans over BOM rows; it is
untouched because it feeds stored and printed reports.

**Interlock, both layers.** `canEndSession = allRequiredFeedersVerified || isFreeScan`, with the
SPLICING tab's existing `disabled` / `opacity-50` / tooltip treatment and the `(N remaining)`
affordance; Cancel shows its label while END is locked because it is then the only way out.
Server side, a **fourth inline 409 gate** in `PATCH /sessions/:id` alongside the three that already
existed there (splices-must-go-through-QA, FIFO, pending deviations) — a disabled button is
bypassable by PATCHing the status directly. It reuses `sessionBomItems` + `normalizeFeederNumber`,
the same feeder comparison the report's `missingCount` uses, and its `current` projection had to be
widened from two fields to six to carry `bomId`/`bomSnapshot`/the skip fields.

**Two exemptions, both load-bearing.** Free Scan Mode has no BOM, so `totalRequired` stays 0 and
`isComplete` is false for ever — gating it would leave the operator with no way to finish and the
session's work stranded. And an **approved** `bomVerificationSkipped` is exempt because Module 1
exists precisely so a QA officer or supervisor can authorise proceeding without full verification;
the gate must not override its own escape hatch.

**Auto-submit, and why it is the interlock's counterpart rather than a separate tidy-up.** With END
now refusing to close an unfinished changeover, a session whose operator simply walked away would
have no path forward at all. `autoSubmitStaleSessions()` in `services/admin-background-jobs.ts`
promotes a changeover idle for 6h to QA by calling **the exported `completeLoadingStage`** — the
exact transition the END button triggers — so an auto-submitted session is indistinguishable
downstream, plus a `qa_request` notification and a `SESSION_AUTO_SUBMITTED_STALE` audit event
(new member of the `AuditEvent` union) so it is never mistaken for a deliberate submission. It
follows the existing job pattern (10-minute interval, `unref()`, `ADMIN_BACKGROUND_JOBS=false` in
tests) and is exported so a test can call it directly, like `remindPendingHandovers`.

**The inactivity signal is composed, and the window is computed in the database's clock domain.**
`sessions` has **no `updatedAt`** (only `start_time`, `end_time`, `splicing_submitted_at`,
`created_at`), so "inactive" is `GREATEST(start_time, max(scan_records.scanned_at),
splicing_submitted_at)` compared with `now() - make_interval(hours => 6)`. Using `start_time` alone
would promote a changeover that has been scanned continuously for seven hours — a data-integrity
fault, not a tidy-up. Comparing a JS `Date` against a `defaultNow()` column is the trap recorded
above for the handover reminder (5h30m skew, reminder never fired); a six-hour window is far more
exposed to it. Splices are deliberately excluded: `splice_records.changeover_id` is a text column
holding two formats and cannot be joined reliably, and a `status='active'` session is not in the
splicing phase anyway. `active_splicing` is out of scope — its equivalent transition is
`splicing_pending_qa`, a different path.

**A race in the job that is documented rather than closed.** `completeLoadingStage` updates the
status unconditionally, so the job re-reads the row immediately before calling it. That narrows the
window in which a session closed between the candidate query and the update could be dragged back
out of `completed` to microseconds; it does not close it. Marked with a `ponytail:` comment naming
the upgrade path (a conditional `UPDATE ... WHERE status='active'` inside `completeLoadingStage`).

**Test lesson worth keeping: `auditLog` is fire-and-forget.** It chains the insert onto a
module-level promise and returns **without awaiting it** — deliberately, so "audit logging must not
break the request path" (`lib/auditLogger.ts:181-183`). So an audit row lands *after* `await
auditLog(...)` resolves, and a test that asserts on it immediately is racing. That is exactly how
`auto-submit-stale.test.ts` passed on its own and failed when run alongside another file under load.
The test now polls for the row rather than pretending the write is synchronous. Two other shape
facts cost a round trip: the event name lives in the **`action`** column (not `event`), and
`entityId` is the **bare session id**, not `session:<id>`.

**Test isolation for the interlock.** The close path already had three 409 gates above the new one,
so `loading-interlock.test.ts` asserts the specific `missingCount` body rather than a bare 409 —
a bare 409 could be the FIFO gate firing and would pass for the wrong reason. FIFO is kept inert by
construction: `findEarlierUnfinished` returns null when a session has no accepted
`changeover_operators` row, so the fixtures create none. Free-scan-ness in the auto-submit fixtures
is `bomId: null` throughout, since the job keys purely on status and inactivity.

**The close gate broke one existing test, correctly, and the fix was in the fixture.**
`deviations.test.ts` closed changeovers whose BOM was entirely unverified and expected 200 — that
only passed because closing an unfinished changeover *was* the bug. Two closes in that file expect
to succeed (the approved-deviation and rejected-deviation cases; the pending case is answered by the
deviation gate above mine), so those two now call a `verifyFixtureFeeder` helper first. It is
deliberately NOT in `makeSession`: the tests that scan `F01` through the API would then hit the
duplicate-scan path and fail for an unrelated reason — which is exactly what happened on the first
attempt, and is worth remembering before moving a fixture's setup up a level.

**A flake I first explained wrongly, and the correction.**
`operator-scope.test.ts` > "my-stats returns a chartable series without the trashed session" failed
once, with the session's `start_time` reading back 5h30m ahead of the process clock — so its day
bucket landed on *tomorrow*, outside the 7-day window. I recorded that here as the latent IST-naive
skew on session rows. **That was wrong.** Measuring the round trip directly
(`INSERT … RETURNING start_time, start_time::text, now()`) gives a **0.0-minute delta**: the column
is written and read back as the same instant, and the connection's `TimeZone` is `Asia/Kolkata`
throughout. Re-running the test passes unchanged. The real cause was the DB clock and the Node
process clock disagreeing transiently — this machine's clock demonstrably drifts (uptime read
`3:20`, then `2 days`, then `48 min` within one session).

The lesson is the one worth keeping: I inferred a mechanism from a **single observation** of a
number that *looked* like a timezone offset, and wrote it down as fact. `+5h30m` is exactly the IST
offset, which made the wrong explanation feel obvious — the cheap disproof was one `RETURNING`
clause away. Prefer measurement of the round trip over a plausible story about the offset. The
assertion now prints the response so the next occurrence is diagnosable without a bisect; the test
itself is unchanged.


**Two mistakes worth keeping, both caught by running rather than reading.** `auditLog` is
fire-and-forget (above), and my first instinct for `operator-scope` was to add
`ADMIN_BACKGROUND_JOBS=false` — it changed nothing, because the new job was never the cause. The line
was reverted rather than left in as decoration.

---

# Deviations: the register, analytics + export, reminders, and supervisor visibility

**Context.** The deviation workflow was complete but one-directional: a QA officer saw only what was
still `pending`, so once a decision was made the record left the UI entirely — it survived in the
database and in one changeover's report, and nowhere else. No filter, search or export; no
cross-changeover view; no reminder for a deviation that had stalled a closure (handovers had one);
and since the role/nav change a supervisor could not see deviations at all. Four slices, no schema
change and no migration — every field already existed.

**Slice A — supervisor READ access. This reverses the earlier "supervisor drops all four Quality
screens" decision, deliberately.** `mayRead = requireRole("qa","supervisor")` on the four reads;
`mayManage = requireRole("qa")` on every write. A supervisor oversees the substitution record — what
was swapped, by whom, what was written about it — without holding the quality gate. The page renders
read-only for them (no editors, no upload, no report checkbox, no approve/reject) with a
"Read-only — QA makes the decision" line; attachments stay viewable, because they are the evidence.
The nav and route guard followed automatically from `PAGE_ACCESS` — the payoff of the single-table
work. Three of those reads had **no guard at all** before this (`/deviations/:id` and both
attachment GETs), so operator and storekeeper could fetch a deviation and its paperwork by id; they
are now qa+supervisor.

**Slice B — the register.** `GET /deviations` with status (`pending|approved|rejected|all`, default
`pending` so a caller that omits it gets the queue's meaning), date range, feeder, line, session,
free-text search over substituted/standard component, reason and reference, plus limit/offset and a
`total`. Newest first. The page gained **Awaiting decision | History | Insights** tabs; the Pending
tab is untouched — same endpoint, same oldest-first order, no filters. Two details that are easy to
get wrong: the feeder filter normalises **both** sides through `sqlFeederExpr` (comparing the raw
column spelling is described in that file as "the whole bug"), and the date bounds compare inside the
database (`>= ${from}::date`, `< (${to}::date + interval '1 day')`) so `to` covers the whole day and
no JS-Date/UTC mismatch creeps back in.

**Slice C — analytics and export.** The register export is a `deviations` report type plugged into
the pipeline that already existed: `ReportService.generateDeviationRegisterReport` + the allowlist
and switch in `routes/reports.ts`, so it inherits pdf/xlsx/csv, `recordExport`, the export history
and the archive policy for free. A `GET /reports/deviations` preview route was added too, mirroring
the other types — without it the /reports page's fetch switch had no case and threw "Invalid report
type" while the export worked, a mismatch that would have read as a broken preview. The Insights tab
**aggregates in the browser** from rows the filter bar already returned (four recharts panels,
`hsl(var(--primary))` bars over `hsl(var(--border))` grids, matching QAInhouseRejection): a server
aggregate would have been a second query with its own filter logic to keep in step.

**Slice D — reminders and bulk decide.** `remindPendingDeviations()` follows the handover reminder:
interval + `unref()`, stateless (window derived from `raised_at` each tick, so no "last reminded"
column), a **DB-clock-domain** window, `pushNotification` to qa, bounded at 2h→8h — 2h because the
splicing QA gate already documents that as its deadline, 8h because past that the shift is gone. It
is the one record that blocks a closure, so it will not resolve itself.
`POST /deviations/bulk-decide` reuses an extracted `applyDecision` — the same compare-and-set, audit
entry and notification the single routes use. A bulk endpoint that wrote one summary audit entry
would weaken the trail precisely where the batches are largest. Per-row outcomes come back, because a
partial result is the normal case when two QA logins share a queue. Approve-in-bulk is confirmed
explicitly; it is the quality gate for every row in it.

**Verification.** `deviation-register.test.ts` (new, 15 tests): the register (default status, status
filter, normalised feeder, search, pagination, supervisor can read, operator 403), bulk decide
(per-row audit entries, partial batch reported, supervisor 403), the reminder window (a 3h-old one
chased; 10-minute and 9-hour ones not; a decided one never), and the export (the generator returns
rows; `deviations` passes the allowlist — asserted via the *format* error, which proves the type got
past the allowlist without writing a file). Fixtures back-date with SQL `now() - make_interval(...)`,
because every window here is deliberately computed in the database's clock domain.

**A test bug, not a code bug:** the partial-batch test initially sent the same row the reminder test
depended on being pending, and approving it there consumed the fixture — which also made "never
chases a decided one" pass on an empty list. Separate fixtures fixed it; the reminder now genuinely
fires. Same class as the earlier empty-list false pass: an assertion that a list does NOT contain
something is satisfied by an empty list.

**A harness bug in the browser check:** `buttons` holds strings (mapped `textContent.trim()` in the
page), but the negative assertions compared `b.textContent === "Reject"` — `undefined === "Reject"`,
so "supervisor sees NO Reject control" passed for no reason. The positive assertion is what caught
it. And the History assertion searched only the first 400 characters of the page, which is all
header and nav, so it never reached the record.

**Verified:** 29 files, 378 passed / 14 skipped / 0 failed — the count reconciles exactly (previous
358 + 16 from the new file + 18 from three new matrix rows at 6 assertions each). Browser, per role,
13/13: QA sees Approve/Reject/checkboxes and no read-only notice; a supervisor sees none of the
controls, no checkboxes, is told it is read-only, has the Deviations nav link, and History shows the
record with its decision. No console errors.

---

# Two real defects fixed, and two "known issues" that were not

Working back through everything flagged as outstanding. Two were genuine; two were my own stale
or mistaken claims, corrected here so they are not carried forward again.

**FIXED — the auto-submit race is closed, not narrowed.** `completeLoadingStage` updated the status
unconditionally, so a session closed between the stale-session job's read and its write could be
dragged back out of `completed` into the QA queue. The job re-read first, which shrank the window
but could not close it. Both of the function's UPDATEs are now conditional on
`status = 'active'`, and it returns **`null`** when nothing matched. That is safe because all three
callers already guard for `active` — the explicit submit-qa route and both after-scan
auto-transitions — so no legitimate path changes; only the race does. The null is handled at each
caller so none of them reports a transition that did not happen: submit-qa returns 409 rather than
claiming `pending_qa`, the two auto-transitions leave the in-memory session alone, and the job skips
its audit and notification. This also closes the same window for two concurrent submits.

**FIXED — the report contradicted itself on completion.** `completionPercent` was
`okScans / bomRows`: the numerator counted **scans** (one per FEEDER) and the denominator counted
**BOM ROWS**, and one feeder can carry several rows. On a two-row BOM with one feeder scanned it
read **"50% complete"** alongside **"missing: 0"** — verified, not asserted: the new test fails on
the old expression with exactly `expected 50 to be 100`. It is now derived from `missingCount` via a
shared `completionPercentFrom`, so the two figures cannot disagree by construction. Applied at both
call sites (the report payload and the summary) because two copies of a formula is how they drifted
in the first place. `feeder-number-matching.test.ts` gained the case that distinguishes them (one
feeder, two BOM rows); the existing assertions used a one-row BOM, where both formulas give 100 and
so proved nothing.

**NOT A BUG — the free-scan progress bar.** I had flagged it as showing a misleading 0% while END
stayed enabled. The whole BOM panel is already wrapped in `{!isFreeScan && …}`, so it never renders
for a free-scan session at all. The flag came from the readability work's notes rather than from the
code, and I repeated it without checking.

**NOT A BUG — the `isValidIpOrCidr` trailing-slash allow-all.** I cited this from the memory INDEX,
which still read "UNFIXED". The memory file itself, and the code, both say otherwise:
`ipMatch.ts` routes both `matchesIp` and `isValidIpOrCidr` through one strict `parseEntry` that
rejects a bare `192.168.1.0/` (`!prefixRaw`), non-digit prefixes (`PREFIX_RE`, deliberately not
`Number()`, which is what read `""` as `/0`), `…/24/8`, and any whitespace. The index line was the
stale part; corrected. **Lesson: an index is a summary, and a summary can rot while its file stays
accurate — check the file.**

**Also fixed:** the stale comment in `routes/deviations.ts` pointing at a `requireNoPendingDeviations`
that was never written under that name; it now names the real inline `countPendingDeviations` check
in the close path.

**Checked and deliberately left:** `dashboard.tsx`'s `showTrashBin` queries are dead code
(`setShowTrashBin` is never called), not a defect — deleting another author's dead code is not this
change's job. The failed `smt-verification.service` unit points at a missing
`/usr/local/bin/system-restart-recovery.sh`; that is machine configuration, not the repo.








---

# BOM re-import, mandatory Sr No, and prefix-tolerant spool matching (2026-10-12)

Three features, requested together, that turned out to need very different amounts of work. Two of
them were mostly *already there*; the third was the real defect.

## 1. Prefix-tolerant matching — the actual bug

**Symptom.** A spool label prints the vendor's own prefix in front of the part number it is: the BOM
says `CQ05S8F5600T5E` (Royal Ohm CQ series, per `docs/samples/`), the label scans
`30PCQ05S8F5600T5E`, and verification rejects it.

**Root cause.** Every comparison was a bare exact string compare — `trim().toUpperCase() ===` —
and it was duplicated across **five backend sites and three frontend ones**, each of which would
have needed fixing separately:

| Site | What it compared |
|---|---|
| `services/scan-validation-pipeline.ts` | 8 near-identical `matchMpnN` methods + a tokenized internal-PN check |
| `routes/verification.ts:938`, `:2157` | two copies of the same mpn1..8 block |
| `routes/sessions.ts` `verifyMPN`, `verifySpliceMpn`, and the report's inline block | three more, each with its own spelling |
| `services/validation-service.ts:127` | `scannedMpn === expectedMpn`, not even case-folded |
| `feeder-scanner`: `utils/mpnUtils.ts`, `data/bom.ts`, `Splicing.tsx`, `ActiveSession.tsx` | the client-side mirrors |

**Decision: one shared matcher, exact-first, with hand-written prefix and suffix lists**
(`lib/scanMatch.ts`). `normalizeScan` uppercases and drops whitespace/control/zero-width characters;
`matchesBomValue` compares for equality, and only then tries removing **one listed prefix and one
listed suffix**. `matchScanToBom` wraps it for a whole row, with **an exact match anywhere in the row
beating any stripped one**, so a sibling value cannot shadow an MPN that legitimately starts with a
prefix character.

**A spec disagreement, resolved explicitly.** The request said "the prefix can be anything, up to 4
letters, and the suffix up to 2". Read literally that overturns the same document's rule 4 ("Do NOT
use contains, fuzzy, or partial matching… this prevents false positives that would wrongly accept the
wrong component") and flips two of the eight test cases it mandates (`XX30PCQ05S8F5600T5E` and
`CQ05S8F5600T5E123` must NOT match). On an SMT line a false positive loads the wrong reel and nothing
downstream catches it, so the loose reading was rejected in favour of **enumerated** lists whose
entries may be up to 4 chars (prefix) and 2 chars (suffix). The practical coverage is the same; the
difference is that every accepted prefix is one a human wrote down. All eight mandated cases stay
green, negatives included.

**Deliberately NOT unified: precedence and tokenization.** `verification.ts` tries MPN1..8 *before*
the internal part number; `sessions.ts` does the reverse; and the internal part number is tokenized
on `/\s+/` in one place and `/[\s/]+/` in another (the latter pinned to the client by a comment).
Those disagreements change which `matchedField` a scan reports, so unifying them would quietly move
existing report output. The matcher unifies the **comparison** only. `matchesBomValue` exists as a
separate export precisely so each site can keep its own order.

**The trap that would have broken the real customer BOM.** `normalizeScan` strips whitespace, and the
real file stores a multi-token internal part number (`INTBUZ/R&D/R1.1 /T-206506`). Normalizing the
stored value *once* collapses it into a string that equals neither token, so every scan of that
BOM's internal number would have started failing silently. `bomScanValues` therefore normalizes the
whole value **and each token individually**, and there is a test that fails if it stops doing so.

**Why the function exists twice.** `lib/shared` is not a workspace package, and
`scripts/package-release.sh` **deletes it from every release tarball** while gating the rest of the
tree behind a hardcoded keep-list. Adding a shared package would mean editing release tooling that
this repo's own history says fails silently when missed. So `scanMatch.ts` is one deliberate copy per
artifact, with the **same test table in both** `__tests__/scanMatch.test.ts` files. The client copy is
advisory — the server is authoritative and stores the result — so drift costs a confusing message,
not corrupt data. If that trade ever stops being worth it, revive `lib/shared` *and* fix
`package-release.sh` in the same change.

**Verified.** 26 tests per copy, including all eight mandated rows, the three negatives, exact-first
ordering, ambiguity, and the multi-token case. Full api-server suite: **414 passed / 0 failed**.

## 2. Sr No — enforcement, not construction

`bom_items.sr_no` already existed, was already parsed by the wizard, already rendered first in the
table, and the real customer file already carries `SR NO` as column 1. What was missing was
*enforcement*, plus two latent bugs found on the way:

- **`HEADER_ALIASES` had no `srNo` entry**, so `headerIndex.srNo` at the CSV branch was *always*
  undefined and every server-parsed row stored a blank sequence number. Fixed (aliases `Sr No`,
  `Sr. No.`, `S.No`, `Serial No`, `SL No`, …).
- **`HEADER_ALIASES` had no `values` entry either**, and `headerIndex.values` was read at the same
  place — the Values column of every customer sheet was being parsed into nothing. Fixed.

**Header-row detection.** The customer's own workbook is not a clean table: its first rows are a
title block (`BILL OF MATERIAL`, `Format No.: RF/`, `Rev No :- 00`, …) and the real header only
appears after them (row 3 of 15, in the sample). Assuming row 0 was the header meant a raw customer
file either failed or imported the title block as data. `findHeaderRow` scans the first 20 rows for
the one naming a **Feeder Number** column — that specific anchor, so a stray title-block cell reading
"Description" cannot win.

**And the workbook carries its header row TWICE** (rows 3 and 4 of the sample). Importing the repeat
created a feeder literally named "Feeder Number" and an item whose Sr No was "SR NO". `sheetRowsToItems`
now skips a row that matches the header cell-for-cell. The test asserts **8** items from the real
sample, not 9 — that number is the regression signal.

**`assignSrNo`.** Blanks are filled by position, **skipping numbers the file already uses**, so a
half-numbered sheet does not collide with itself. Duplicates in the file are **reported, not silently
repaired** — a colliding Sr No is a real signal about the customer's workbook — and renumbering is
opt-in via `renumberSrNo`, which numbers everything 1..N in file order.

**Export.** `"Sr No"` is the first key of the BOM export row (`routes/reports.ts`). That one line is
the whole change: `export-service` derives the xlsx columns, the PDF headers and the CSV header from
`Object.keys(reportData[0])`, so insertion order *is* column order.

**Verified against the real artifact.** `bom-sr-no.test.ts` reads
`docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).xlsx`, parses it end to end, and asserts
the 8 feeders and the customer's own non-sequential Sr Nos (`1, 2, 13, 14, 15, 16, 17, 18`) are
preserved verbatim. 16 tests.

## 3. Re-import — replace in place, irreversibly

**The spec's "re-link history to the new line items" does not apply here.** There is no foreign key
from any history table to `bom_items`: `feeder_scans` and `scan_records` are keyed by a feeder
**number** plus a session, `splice_records` by a changeover id, and `changeover_sessions.bom_id`
points at `boms`. Keeping the BOM id therefore preserves history **automatically**, and closed
sessions additionally read their own `bom_snapshot`. Feature 1.5 collapsed from a re-linking
subsystem into a read-only orphan *report*: which feeder numbers the recorded history still
references that the new file no longer contains. Nothing is deleted or rewritten.

**Decision: replace in place, and hard-delete the old items.** The user chose the irreversible option
explicitly, after the alternative was spelled out (soft-delete would have kept the previous revision
in the BOM's Trash). Because the replaced rows cannot be recovered, the irreversibility is
**mitigated rather than hidden**: a `BOM_REIMPORTED` audit entry inside the same transaction records
the before/after counts and the new revision, the route stays behind `requireStepUp`, and the preview
says in as many words that the confirm is permanent. `BOM_REIMPORTED` was added as its own event
rather than reusing `BOM_IMPORTED`, so a destructive replace is findable by event name — the same
reason `BOM_PERMANENTLY_DELETED` already exists.

**`preview` defaults to TRUE.** Everything before the transaction is a `SELECT`, so a caller that
forgets the flag gets the diff and writes nothing. Committing requires an explicit `preview: false`.

**A bug the integration test caught, which is why it was worth writing.** The first version accepted
the bare-array body the import wizard has always posted — but **an array cannot carry a second
field**, so `preview: false` was unreachable: the commit path could never be entered. `readItemsFromRequest`
now also accepts `{ items: [...], preview, renumberSrNo }`. The array form still works and still
previews only, which fails closed.

**Second bug, same run.** `hasMeaningfulBomValue(value)` did `value.trim()` on a `string`. A caller
that omits an `mpnN` key (a partial array is a real request shape — the sheet parsers always emit
every key, a hand-written payload need not) threw a TypeError, which surfaced as **500 on a request
that should be a 400**. It now tolerates nullish. This was latent in the original import route too;
it was simply unreachable there.

**Diff key.** The spec said MPN/P/N with Sr No fallback. Feeder number is the right identity for
*this* codebase — it is what scans match on, what the report joins on, and what the table is ordered
by — and keying on MPN would mark every row removed-and-added the moment a customer reorders their
sheet or corrects a part number, which is exactly the change the user is trying to see. So:
`feeder_number` primary (compared with the existing `normalizeFeederNumber`, so `FL-32` and `fl32`
match), `sr_no` fallback for a row whose feeder moved, and **every changed field is listed**, not
just a count. A case/punctuation-only feeder change is still reported as a change, because the stored
value genuinely does change and a preview that stayed silent would be lying about what the confirm
button does.

**Schema.** Two new columns on `boms`, via an idempotent one-off script
(`lib/db/src/add-bom-revision-columns.ts`, mirroring `add-cavity-count-column.ts`):
`updated_at` (nullable — a `created_at` default would assert someone touched it when it was made) and
`revision_number` (integer, default 1, bumped in place). **`revision_number` is deliberately separate
from `revision_label`**, which belongs to the new-row revision lineage (`parent_bom_id`/`is_latest`,
still live at `bom-comprehensive.ts:165`). The app therefore has two meanings of "revision"; merging
them is a larger change than this request and was not done.

**Gotcha for anyone editing `lib/db`:** it is a `composite` project with `emitDeclarationOnly`, so
api-server reads its **built** `dist/*.d.ts`. A schema edit is invisible to `tsc` until `npx tsc -b`
is run in `lib/db`. That is what "`updatedAt` does not exist" meant.

**Verified.** `integration/bom-reimport.test.ts` (9 tests, real database, `DATABASE_URL_TEST`-gated)
proves the preview writes nothing, that a forgotten flag still writes nothing, that a confirm replaces
atomically and bumps the revision exactly once while keeping id and `created_at`, that an invalid row
refuses the whole batch leaving the BOM untouched, that a header-less file is refused with the
parser's own message, that Sr No is generated, that a scan row survives the replace with its data
intact while its feeder is reported orphaned, that a locked revision is refused, and that the audit
entry records what was replaced.


## A short JWT_SECRET made three integration files order-dependently red (2026-10-12)

**Found while** verifying the BOM work against a scratch DB. Three integration files
(`autolegacy-ordering`, `feederFlow`, `qa-name-attribution`) set
`process.env.JWT_SECRET ??= "integration-test-secret"` — **23 characters**, below the 32-char
minimum. Every token they signed was rejected by the auth guards, so every authed request in those
files came back **401**, which reads exactly like a broken feature rather than a broken test
fixture. (Same failure mode already recorded for the local dev env.)

**Why it was intermittent rather than always-on.** `??=` only assigns when the variable is unset, and
vitest runs several files per worker. Whichever file ran *first* in a worker decided the secret for
the rest of that worker — so a long-secret file running first masked the bug entirely, and these
three files passed. Adding one more integration file changed the file→worker distribution enough to
put a short-secret file first, and the suite went red in files nobody had touched. That is the worst
shape a test bug can take: it looks like a regression in whatever was changed last.

**Decision: raise all three to the 32+ char default the other integration files already use**, with a
comment naming the minimum and the `??=` hazard. Verified by forcing a long secret (`6 passed`) and
by running each file alone (`feederFlow` 2, `qa-name-attribution` 3, `autolegacy-ordering` 6).

**Checked and deliberately left:** the remaining integration-suite noise is *contention*, not
correctness. With 30 files each cold-importing the whole API, `hookTimeout` (60s, raised from 10s
when there were nine files) and `testTimeout` (30s) are both exceeded occasionally under parallel
load. Every file that timed out passes when run alone. Raising the ceilings would hide a real
throughput problem rather than fix it; the honest fix is fewer cold imports per worker, which is a
separate decision.


## Re-import read a CSV's header as seven rows, so editing an MPN was a no-op (2026-10-12)

**Phase 0 of the remediation pass. Reproduced before changing anything.**

**The report.** Re-import a BOM after editing `MPN 2` and `Make`: the preview said nothing had
changed, confirm appeared to do nothing, and repeating the import reproduced the same nothing.

**What was NOT wrong.** Measured, not assumed:

* the diff compares and names **all 25** columns — each was mutated in turn and each reported
  exactly one changed row naming that field;
* the `.xlsx` path parses the customer's real workbook correctly, `MPN 2` and `Make 2` included;
* `HEADER_ALIASES` covers every column of the real workbook;
* CSRF is not involved — `main.tsx:26` patches global `fetch` to attach `X-Requested-With`, so the
  dialog's two raw `fetch` calls (which look like they would 403) pass;
* `PasswordConfirmModal` closes itself before firing `onConfirmed`, so there is no loop.

**The cause.** The customer's own CSV has a **header row spanning physical lines 6–12**, because two
of its header cells are quoted and contain a newline:

```
SR NO ,Feeder Number ,Item Name,RDEPL PART NO.,"
Required Qty  
",Reference,Values,"Package/
Description",DNP Parts,"Make/
Supplier 1",Part No. ,"Make/
Supplier 2",Part No. ,"Make/
Supplier 3",Part No. ,Remarks
```

`parseCsvRows` did `split("\n")` **before** `parseCsvLine` ran, so that one header became seven
rows. Only the four columns on physical line 6 were ever indexed, and the file's 8 data rows came
back as **20 fragments**. Every `mpn*` and `make*` column therefore parsed blank on *both* sides of
the diff — so editing `MPN 2` or `Make` changed nothing that was being compared. Silent, stable, and
therefore repeating forever. It is also invisible to a tidy synthetic fixture, which is exactly why
it survived the original test suite.

**Decision: parse the whole document at once**, tracking quotes and commas across the entire string
rather than per line, and delete the now-orphaned `parseCsvLine`. One fix at the root — every CSV
caller routes through `parseCsvRows`, so import and re-import both heal together. A CSV with no
multi-line quoted field parses identically to before.

**Evidence.** `artifacts/api-server/src/__tests__/bom-reimport-preview.test.ts` — **7 of 12 tests
fail against the unfixed parser**, and the same 12 pass after. The file then pins the parser against
the customer's real `.csv` and `.xlsx`, and runs the per-column change table over the real rows.

**Found on the way, deliberately NOT fixed at first — the sheet's footer block is read as rows.**
Below the last real row the customer's CSV carries a bare-PCB row (Sr 19, no feeder number) and a
sign-off block (`Sr.No. | Rev. No. | …`, `PREPARED BY- MS. VAI`). `sheetRowsToItems` returned all
three, because they are not blank, and the re-import route then refused the **whole file** with
`missing feeder number`. That is the "errors" half of the report.

> **SUPERSEDED (2026-10-12, same day).** Left unfixed pending a decision because it changes what
> lands in a customer's BOM. **The decision was made and the fix is complete — see "Skip only
> TRAILING non-BOM rows" below.** The paragraph above records the state at the time of writing; it
> is no longer the behaviour.

**Also decided here:** the commit failure now renders the server's own status + message inline in
the dialog instead of only in a toast, since a toast that has scrolled away is indistinguishable
from "it did nothing".

**Test status.** api-server unit **426 passed / 0 failed** (414 before, +12 new). BOM re-import
integration **10 passed / 0 failed** against a fresh scratch DB, including a new round-trip guard
that re-imports a file twice and asserts the second preview reports zero changes — the test that
would catch a phantom diff from a value that does not survive storage and read-back.


## Skip only TRAILING non-BOM rows, and say which (2026-10-12)

**Decision (user's).** A row with no feeder number is dropped **only if it trails**: it comes after
the last row that *does* name a feeder. Every dropped row is listed in the preview
("Ignored N trailing non-BOM rows: …"). A feeder-less row **between** feeder rows is a real defect
in the sheet and still refuses the file, named in the dialog. Same rule in the CSV and `.xlsx`
paths. Dropped rows never consume a Sr No.

**Why trailing-only.** The customer's sheet puts its sign-off block *below* the data, so "after the
last feeder" is exactly the sign-off. A gap in the middle is a different thing entirely — a row the
customer forgot to number — and silently dropping it would renumber everything below it, changing
the sheet's own Sr Nos without saying so.

**Implementation.** One place, `sheetRowsToItems`, so both parse paths and both routes inherit it:
find the last index holding a feeder number, keep everything up to it, report the rest. A sheet that
names no feeder at all drops nothing — it is refused row by row rather than silently emptied into
"no data rows".

**Evidence.** `bom-reimport-preview.test.ts`, 16 tests: the real sample's sign-off block comes back
as `ignoredTrailing: ["19", "Sr.No.", "PREPARED BY- MS. VAI"]` with 8 items and no generated Sr No;
a feeder-less row in the middle is kept so the route can refuse it; a feeder-less sheet drops
nothing. Integration: **the customer's real CSV re-imports end to end (8 items, 200)**, and a second
preview of the same file reports zero changes.

**Also pinned, awaiting a decision — the CSV's part numbers land in the wrong slot.** The workbook
names its three supplier part columns `SPOOL Part No. / MPN 1..3` and maps them correctly. The CSV
repeats a bare `Part No.` three times; `mpn1..8` only accepts the numbered forms, so none reaches an
MPN slot. `internalPartNumber` (whose aliases do include a bare "Part No") claims the **first** one —
so the KEMET part number is filed as the internal P/N — and the 2nd and 3rd are dropped. A
CSV-imported BOM therefore verifies a spool by internal P/N but not by MPN. Fixing it moves which
column is stored where, so it is a decision, not a silent fix; `KNOWN FINDING` test carries the
evidence next to the workbook's correct mapping.


## Phase 1.1 — what a re-import actually rewrites, measured (2026-10-12) — DECISION PENDING (SUPERSEDED 2026-10-18; the “modern table” label was wrong — see “BOM snapshot for modern changeovers”)

**Measured, not inferred.** The dev database was copied into a scratch database
(`pg_dump` → restore, read-only on dev; dev confirmed unchanged afterwards) so the numbers are real
and the backfill could be exercised without touching live data. Scratch dropped at the end.

### The read rule, from the code

`sessionBomItems` (`routes/sessions.ts:505`) is the only snapshot-aware reader:

```
if (status === "completed" && Array.isArray(bomSnapshot)) return snapshot;
return live bom_items;
```

and `verificationService.validateScanAgainstBom` (`:207`) reads **live `bom_items` with no status
filter and no snapshot at all**.

**The finding that reframes this item: `bom_snapshot` exists on `sessions` ONLY.** The modern
`changeover_sessions` table has no snapshot column — verified against `information_schema`, where
the sole match is `sessions.bom_snapshot`. So a completed or QA-confirmed **modern** changeover
reads the live BOM forever. That is exactly the bug `lib/bomSnapshot.ts` was written to fix for the
legacy table, re-introduced by the newer one. Today's exposure is zero only because
`changeover_sessions` is **empty in dev** (0 rows); it becomes real the first time the modern flow
closes a session.

### Sessions per status (dev, 52 sessions, 13 BOMs)

| status | sessions | with snapshot | no BOM | reads LIVE |
|---|---|---|---|---|
| completed | 45 | 8 | 11 | **26** |
| active | 4 | 3 | 0 | **4** |
| qa_confirmed | 2 | 2 | 0 | **2** |
| cancelled | 1 | 1 | 0 | **1** |

Only statuses present in the data are listed; there is **no `rejected` session status** on either
table — QA rejections live in `qa_rejections`, which holds no BOM read of its own.

### Per-BOM exposure — the affected-session list a re-import would change

| BOM | total | active | qa_confirmed | completed (live) | completed (frozen) | cancelled |
|---|---|---|---|---|---|---|
| 2 | 21 | 0 | 2 | 17 | 2 | 0 |
| 3 | 4 | 1 | 0 | 2 | 1 | 0 |
| 14 | 2 | 1 | 0 | 1 | 0 | 0 |
| 1 | 1 | 1 | 0 | 0 | 0 | 0 |
| 23 | 1 | 1 | 0 | 0 | 0 | 0 |
| 16 | 7 | 0 | 0 | 2 | 5 | 0 |
| 12 | 2 | 0 | 0 | 1 | 0 | 1 |
| 13 | 1 | 0 | 0 | 1 | 0 | 0 |
| 22 | 1 | 0 | 0 | 1 | 0 | 0 |
| 21 | 1 | 0 | 0 | 1 | 0 | 0 |

Every BOM carrying history has at least one live reader; none is currently safe.

### Backfill, run against scratch only

Dry run: **27 sessions across 9 BOMs** with no snapshot. Note `bom 2: 1 item -> 17 sessions` —
that is the 300% case the script's own header describes.

Applied to scratch: 27 written. Live readers fell from 26 to **0** completed sessions. Remaining
live readers: 4 active, 2 qa_confirmed, 1 cancelled.

**Output-preserving, checked rather than assumed:** all 34 completed sessions with a BOM now carry a
snapshot whose array length equals their BOM's live item count (34/34).

### Recommendation (NOT applied — awaiting the user's decision)

**Prerequisite A — freeze the modern flow.** Add `bom_snapshot` to `changeover_sessions` and write
it at close, mirroring `freezeBomSnapshot`. Without this no refuse/warn rule can be correct, because
a finished modern changeover is indistinguishable from a running one.

**Prerequisite B — run the backfill on real data** (explicit approval required; scratch dry-run and
apply already verified).

**The rule, two tiers:**

* **Block — 409, not overridable.** A session doing work right now: legacy `active`; modern
  `active`, `active_splicing`, `incomplete`. A scan already recorded can flip from verified to
  FAILED after the fact, and that is the operator's live screen, not a report detail.
* **Warn, name the sessions, require step-up again.** `qa_confirmed`, `pending_qa`, `qa_in_review`,
  `handed_over`, and `completed` without a snapshot. Correcting a wrong BOM is the feature's whole
  purpose, so refusing outright would block its main use — but the count and session ids go in the
  preview and the confirm dialog.

**`cancelled`:** terminal, no ongoing work, reads live today. Recommend the warn tier, and include
it in the backfill so its report stops moving too.
**`rejected`:** not a session status; nothing reads a BOM for it. Documented, no action.


## BOM snapshot backfill — run on real data, terminal statuses only (2026-10-12)

**Approved and applied to the dev database.** Backup first: `backups/smtverification-pre-bom-backfill-2026-10-12.dump` (615K, 57 table-data entries, `pg_restore --list` verified).

**A defect the dry run caught, fixed before applying.** The script selected on `bom_snapshot IS NULL`
alone, so it would have frozen **session 1109, status `active`** — the exact failure the snapshot
exists to prevent: correcting a wrong feeder number mid-changeover is normal, the operator rescans,
and a snapshot taken before close makes the report keep demanding the old feeder and call it missing.

Fixed with an explicit allow-list, `TERMINAL_SESSION_STATUSES = ["completed", "cancelled"]`, exported
from `lib/bomSnapshot.ts` and used by the script. Deliberately NOT the same list as
`TERMINAL_STATUSES` in `routes/session-guards.ts` (which includes `incomplete`, for the FIFO-close
rule) — the two answer different questions. `incomplete` is excluded here because the report only
reads a snapshot when status is `completed`, so freezing an incomplete session would be ignored
anyway.

**Test:** `integration/backfill-bom-snapshots.test.ts` spawns the real script against a scratch DB
seeded with one session per interesting status. **Reverting the filter makes it fail with
`active must not be frozen: expected [ …3 items… ] to be null`** — verified, then restored.

**Applied.** Dry run with the filter: 26 sessions across 8 BOMs (down from 27/9 — bom 23 dropped,
which was session 1109). Applied inside a single transaction: 26 snapshots written.

**Verified after:**
* every completed session with a BOM has a snapshot — `still_null = 0`;
* `length_mismatch = 0` — every snapshot's length equals its BOM's live item count;
* **session 1109 has NO snapshot**, and the four `active` sessions are untouched;
* **report rows identical for 34/34 frozen sessions**, compared on the fields the report renders
  (feeder number, Sr No, internal P/N, qty, reference, values, package, make1-8, mpn1-8, remarks).
  The first two attempts at this check both reported 0/34 and both were wrong — first the snapshot's
  camelCase keys against `to_jsonb`'s snake_case columns, then an integer `id` serialised as `4`
  against `"4"`. The data was correct throughout; the comparison was not. Recorded because a
  measurement that silently answers "different" for the wrong reason is worse than no measurement.

**WHAT THIS DOES NOT DO — the original state is unrecoverable.** The backfill freezes each session's
BOM **as it is today**, not as it was when the changeover ran. Any BOM edit made before today is
already baked into both the live table and the audit log's ability to reconstruct it (the log records
"BOM item #4 edited" with no before/after). So the 300% report bom 2's sessions show today is
preserved, not corrected — the point is that those reports stop changing from here on. This was the
explicit decision when the script was written; restating it here because applying it made it real.

**Still open:** the modern `changeover_sessions` table has no snapshot column and nothing ever sets
it to `completed`/`cancelled`, so every modern changeover reads the live BOM permanently. See the
guard measurement below.


## Re-import guard — all non-terminal sessions block (2026-10-12)

**The rule (user's).** A re-import is refused with **409** while any session on that BOM is
non-terminal. Terminal is exactly `completed` / `cancelled`. Terminal-but-still-live sessions warn
instead: the preview lists them and the confirm dialog names them. The 409 names every blocking row.

**Why it blocks rather than warns.** Sessions read the **live** `bom_items` unless finished, so
replacing the line items rewrites what they report — a scan already recorded can flip from verified
to FAILED because the feeder it matched no longer exists. That is the operator's live screen.

**Both session models.** `changeover_sessions` (modern) and `sessions` (legacy) both carry `bom_id`;
the guard queries both. Checking one would have left the other open.

**TERMINAL is not `TERMINAL_STATUSES`.** `routes/session-guards.ts:47` has
`["completed","cancelled","incomplete"]` for the FIFO-close rule; `verification.ts:430` uses
`NOT IN ('completed','cancelled')`. This guard uses a **third**, shared constant —
`TERMINAL_SESSION_STATUSES` in `lib/bomSnapshot.ts` — because it answers a third question (does this
session still read the live BOM?). The three are deliberately not merged: unifying them would move
report output and the FIFO rule, which is a separate decision.

**Fail-closed.** The check runs before the preview AND again inside the write path, so a session that
starts between the two requests is still caught. If the query throws, the handler's catch answers 500
and nothing is written — a failed safety check can never be read as a clean one.

**Measured first — the reason no release valve was built.** Every INSERT/UPDATE path into
`changeover_sessions` was enumerated: one production INSERT (`verification.ts:219`, in
`POST /api/verification/sessions`), 8 UPDATEs, all in `verification.ts`, writing only `active`,
`pending_qa`, `qa_in_review`, `qa_confirmed`, `incomplete`. **Nothing sets `completed` or
`cancelled`.** Row counts: dev `smtverification` = 0; scratch only what a test creates; production
was **not measurable from this machine** (no prod DB reachable — the client runs remotely). The
endpoint is registered and live but has **no UI caller**: the frontend only calls
`GET /api/verification/sessions/active`. So the table is **dormant, not legacy** — callable, empty,
and with no route in from the app.

**Consequence, stated rather than hidden:** because no modern session can reach a terminal status,
every modern changeover blocks a re-import of its BOM permanently, and there is no close/cancel
action to clear it. The 409 says exactly that and tells the user to contact the developer, rather
than pointing at an action that does not exist. Building an admin-only cancel action (step-up +
audit event) is a **separate item pending the user's approval** — deliberately not folded in here.

**Tests.** `integration/bom-reimport.test.ts`, 24 tests. A refusal is asserted for each non-terminal
status on the legacy model (`active`, `qa_confirmed`, `pending_qa`, `qa_in_review`, `handed_over`,
`active_splicing`, `incomplete`, `splicing_pending_qa`) and for an unfinished modern changeover; the
409 is asserted to name **every** blocking row with its status and model; the warn tier is asserted
to list a cancelled session and a completed-without-snapshot one, and to omit a completed-with-
snapshot one; and a completed session's frozen BOM is asserted byte-identical after a re-import that
really did replace the live rows. **Neutering the helper fails 11 of them** — verified, then
restored.


## Phase 1.2 — one tokenization for the internal part number (2026-10-12)

**Measured first, then decided.** The internal part number was tokenized THREE ways, and the choice
changed which scans were accepted:

| Tokenizer | Where it ran |
|---|---|
| `/\s+/` | live changeover scan submit (`scan-validation-pipeline`), `verificationService.verifyMPN`, the report |
| `/[\s/]+/` | `POST /sessions/:id/scans` (`sessions.ts`), and the **client** (`mpnUtils.buildCandidates`) |
| `/[\s,;/|]+/` | dead code — `ActiveSession.tsx:165`, defined and never called |

For the customer's real value `INTBUZ/R&D/R1.1 /T-206506`, **9 of 10 plausible scans disagreed
across paths**, and the two live scan endpoints accepted different scans for the same BOM. Four
distinct failures: the client offered tokens every whitespace path refused; `verifyMPN` rejected the
BOM's OWN stored value (it compared tokens only, never the whole normalized value); prefix tolerance
was unreachable in the main path because the separator stayed glued to the token (`/T-206506`, so
stripping `30P` from `30PT-206506` landed on nothing); and the sessions endpoint accepted fragments
the rest rejected.

**Decision (user's): strict whitespace tokens plus the whole value — no slash splitting.**

Candidates are: the whole value whitespace-stripped, each whitespace-separated token, and each token
with its leading/trailing `/` trimmed. A token is **never split further**, so `R1.1`, `R&D` and
`INTBUZ` are not candidates — and a prefix does not rescue them (`30PR1.1` strips the listed `30P`,
lands on `R1.1`, finds nothing). One helper, `internalPartNumberCandidates` in `lib/scanMatch.ts`,
used by every path. The client offers exactly these candidates, so the screen and the server agree.

Rejected: adopting `/[\s/]+/` everywhere, which would have made `R1.1` — a revision number — a valid
scan of that row.

**Verdict-change list, per path (the user asked for this before applying).**

* **Newly passing** — every one is the stored value, the edge-trimmed token, or a listed prefix on
  one: the whole value, `30P`+whole, `P`+whole, `T-206506`, `30PT-206506`, `PT-206506`. On the scan
  submit path only `T-206506`, `30PT-206506` and `PT-206506` are new; on verification and the report
  all six are. **No scan newly passes without a listed prefix or suffix.**
* **Newly failing** — `INTBUZ`, `PINTBUZ`, `R1.1`, `30PR1.1`, `R&D`, and only on
  `POST /sessions/:id/scans`, which was the one path accepting them. These are exactly the fail rows
  the user specified. Fragments and a revision number stop verifying a reel.
* **Unchanged** — the adversarial rows still fail: `XX30PT-206506`, `QINTBUZ`, `30P30PT-206506`,
  `T-2065061`, `20650`, `206506`, `INTBUZ/R&D`, `INTBUZ R&D R1.1 T-206506`.

**`verificationService.verifyMPN` was also converted**, incidentally fixing a real defect: it
compared with a bare `normalize(x) === normalize(scanned)` and so had NO prefix tolerance at all —
it accepted none of the vendor-prefixed labels the rest of the app accepted. Its mpn1..8 precedence
and `isPrimary` semantics are unchanged, so `matchedField` does not move.

**Evidence.** `__tests__/internal-part-number-tokenization.test.ts` — the mandated table (whole,
`30P`+whole, `P`+whole, `T-206506`, `30PT-206506`, `PT-206506` pass; `INTBUZ`, `PINTBUZ`, `R1.1`,
`30PR1.1`, `R&D` fail) asserted independently on the scan-submit path, the verification service, and
the report composition, plus an explicit "no path disagrees with any other" assertion and a set of
loose-match guards a `contains`/fuzzy matcher would have failed. The same table is pinned into the
client copy's test. The eight mandated `CQ05S8F5600T5E` rows stay green.

**Reverting the helper fails 8 tests** — the six pass rows, the candidate-list assertion, and the
drift check — verified, then restored.

**New: `__tests__/scanMatch-parity.test.ts`** (the Phase 1.3 drift check). The two `scanMatch.ts`
copies are deliberate — `scripts/package-release.sh` deletes `lib/shared` from every tarball — so the
files are compared directly: everything below the preamble must be byte-identical and the exported
surface must match. It reports the first differing line rather than dumping two files. Proven to fire
by the temporary revert above.

**Left alone deliberately:** `ActiveSession.tsx:165` `tokenizeInternalPartNumber` is dead code —
defined, never called, so it is not a verdict path. Mentioned rather than deleted.


## Phase 1.3 — cross-row prefix ambiguity, and the drift check (2026-10-12)

**The trap.** Two BOM rows hold `ABC123` and `PABC123`. Scanning `PABC123` matches **both** —
outright on the second, and on the first only after stripping the listed `P`. A
`rows.find(row => matches(row))` loop returns whichever comes first, so the same scan verifies a
different feeder depending on how the sheet was sorted.

**Measured reachability first: no production path resolves a scan by VALUE across rows.** Every one
keys the row on the scanned feeder number before comparing: `scan-validation-pipeline` resolves the
row and then matches `bomScanValues` for that one row; `verification.ts:132` builds a `bomMap` keyed
by `normalizeFeederNumber`; `sessions.ts` iterates `feederRows` for a single feeder. So this is a
**contract guard for a public helper, not the fix for a live wrong-reel** — stated plainly rather
than dressed up as a bug fix. It is pinned now because the next flow that resolves by value would
otherwise inherit the trap silently.

**Decision: exact beats stripped, across rows** — the rule `matchScanToBom` already applies *within*
a row, where a listed prefix must not make an exact MPN unreachable. A stripped hit on a sibling is
therefore **not** ambiguity when some row holds the value outright; it is shadowed, exactly as it
would be within one row. Only when nothing matches exactly do stripped hits compete.

New: `resolveScanAcrossRows(scanned, rows)` in `lib/scanMatch.ts` (both copies). It returns
`{ row, ambiguous, matches }`, and **`row` is null when the match is ambiguous**, so a caller cannot
silently take the first hit — the shape makes the wrong thing impossible rather than discouraged.

**Evidence.** `__tests__/scan-ambiguity.test.ts`, 14 tests, the same contract pinned into the client
copy's test:
* the exact row wins **whichever order the rows come in** (both orders asserted);
* a `rows.find(...)` loop is shown to return `prefixed` in one order and `plain` in the other — the
  defect, demonstrated rather than described;
* two rows matching only after stripping is `ambiguous: true` with `row: null`;
* a single stripped hit is accepted without ambiguity;
* an unlisted prefix (`XX`) creates no ambiguity at all;
* empty/absent scan, no rows, and no match all yield nothing rather than a guess.

**Honest limit:** because the helper is new, there is no old code for its tests to fail against. The
"fails on the old code" demonstration here is the naive-loop test above, which encodes what the old
approach does and asserts it is order-dependent.

**The drift check (Phase 1.3's second half) is `__tests__/scanMatch-parity.test.ts`** — landed with
Phase 1.2 and proven to fire by the temporary revert recorded there. It compares the two
`scanMatch.ts` copies below their preambles byte-for-byte, reports the first differing line, and
checks the exported surface matches. It caught a real drift during this phase: an edit applied to the
frontend copy's test but not the server copy's.


## Phase 1.4 — auto-submitted changeovers are marked and visible (2026-10-12)

**The gap.** The stale-session job promotes an abandoned changeover to QA through the SAME
transition the operator's END button uses — deliberately, so the two are identical downstream. That
identity was the problem: nothing on the session said a human had not done it, and nothing said how
much was missing when it went. QA saw an ordinary pending changeover. The fact existed ONLY as an
audit entry, which is append-only and not a queryable per-row flag.

**Decision (user's): two nullable columns on `sessions`** — `auto_submitted_at` and
`auto_submitted_missing_count` — added by an idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
script mirroring `add-bom-revision-columns.ts`. Schema mirrored into Drizzle; `npx tsc -b` run in
`lib/db`. `loadingQaMode` was explicitly NOT reused: it distinguishes an auto-CONFIRMED load, which
is a different fact, and overloading it would have made both unreadable.

* **NULL means "a human submitted it"** — which is every existing row, so nothing was backfilled and
  no row was touched.
* **The mark rides the same conditional UPDATE as the status change**, inside
  `completeLoadingStage`'s `WHERE status = 'active'` path. A session therefore cannot be promoted
  without it, and a promotion that loses the race writes neither.
* **The count is a frozen historical fact** — "missing at auto-submit time". It is never recomputed
  and never cleared, because QA working the queue afterwards would drive a live count to zero and
  the badge would then read as a clean submission, the opposite of its purpose.
* The audit event is kept, now carrying the count too.

**Migration verified on scratch, not dev.** Restored the pre-backfill dump into a scratch database
so it had the OLD shape (0 `auto%` columns), ran the script **twice** — both clean, proving
idempotency — and confirmed both columns land nullable with **0 existing rows marked**. Dev and prod
untouched; scratch dropped. **Applying it to dev/prod needs the user's go-ahead.**

**Visibility — QA board done; report and detail payload NOT yet.** The QA board
(`GET /api/verification/qa-queue`) now selects both fields on both session models, exposes
`autoSubmitted: { at, missingCount } | null` per row (null for a human submission, so it is a marker
on the exception rather than a field every row carries), and accepts **`?autoSubmitted=true`** to
filter, applied after the sort and before pagination so page size still means what it says.

**Tests.** `integration/auto-submit-marking.test.ts`, 5 tests: a stale session with 2 of 4 feeders
missing is promoted with both columns set and the right count; it appears flagged on the board and
the board filters to it; a normally-submitted session is NULL with no badge; a session that moved on
first is NOT marked (the null-return path — asserted by driving `completeLoadingStage` directly on an
already-completed session, which makes the race deterministic rather than timing-dependent); and the
count stays at 3 after QA scans all three remaining feeders, proving it is frozen. **Neutering the
patch fails 3 of them** — the two negatives correctly pass either way, since they assert NULL.
Verified, then restored.

**Fixture trap worth recording:** the job selects on
`GREATEST(start_time, max(scanned_at), splicing_submitted_at) < now() - 6h`, so a test that backdates
only `start_time` and then inserts scans stamped "now" produces a session the job correctly regards
as busy. The first run failed for that reason — the bug was in the fixture, not the job.


## Phase 1.4 — the release hazard: refuse to boot against an older database (2026-10-12)

**The hazard.** The Drizzle schema now declares `sessions.auto_submitted_at` and
`auto_submitted_missing_count`, and Drizzle generates EXPLICIT column lists from it. A build running
against a database without them breaks `completeLoadingStage` — the shared END / submit-qa /
auto-submit transition — and every other read of `sessions`. On a client PC that is the whole
changeover flow.

**Neither deploy path guaranteed the columns.** `install-local.sh` and `deploy-client.sh` both apply
schema with `drizzle-kit push < /dev/null`, which is a DIFF against the Drizzle schema — and on a
database with the drift these repos' own migration scripts exist to avoid, a non-interactive push is
exactly where a column silently does not get added. Neither script ran the `lib/db/src/add-*.ts`
scripts at all.

**Fix, in three parts.**

1. **`lib/schemaGuard.ts`** — `assertRequiredSchema()` queries `information_schema` and **throws**
   `SchemaNotReadyError` naming the missing columns, that the migration is required BEFORE this build
   starts, and the script to run. It throws rather than exiting so it is testable in-process;
   `index.ts` catches and exits(1) before `server.listen`. A connection failure is deliberately NOT
   reported as a missing column — unreachable and unmigrated are different problems with different
   fixes. `findMissingSchemaColumns` is pure, so the decision is unit-testable without a database.
2. **`scripts/package-release.sh`** — `lib/db/src/add-auto-submit-columns.ts` added to the keep-list,
   so the prune cannot drop it from the tarball.
3. **`scripts/install-local.sh` and `scripts/deploy-client.sh`** — an explicit, ordered step running
   the migration **after `pnpm push` and before the service starts**. Order matters precisely because
   the boot guard will refuse otherwise.

**Test.** `integration/schema-guard.test.ts`, 5 tests. The old shape is produced **deterministically
by dropping the two columns**, not by restoring a dump, so the test does not depend on a fixture file
existing. It asserts the guard throws `SchemaNotReadyError` naming both columns, the "BEFORE this
build starts" requirement and `add-auto-submit-columns.ts`; that the error carries the missing list
structurally rather than only as prose; and that restoring the columns lets the check pass again.

## Phase 1.4 — migration applied to the DEV database (2026-10-12)

**Authorised by the user; dev only. Prod waits for the user at deploy time, before the code.**

* Backup first: `backups/smtverification-pre-auto-submit-columns-2026-10-12.dump` (**621K**, 57
  table-data entries, `pg_restore --list` verified readable).
* Columns before: **0**.
* Ran the script **twice** — both clean, proving idempotence.
* Both columns land `timestamp without time zone` / `integer`, both **nullable**.
* **0 rows marked**; **52 sessions unchanged**.

**Filename note.** The decisions log is `.dev-docs/decision.md` (singular), 7958 lines, git-tracked —
there is no `decisions.md` in this repo, and all entries including this one went to the singular file.


## Phase 1.4 — the three surfaces, and the two-branch trap (2026-10-13)

**The trap, found by measurement.** `buildSessionReportPayload` has **two branches**: it first queries
**`changeover_sessions`** in raw SQL with a fixed column list, and only if that join returns nothing
does it build from the legacy **`sessions`** row. The first attempt edited the changeover branch,
which my test never reaches — and, worse, which the feature can never use: the stale-session job
promotes rows in `sessions`, and a changeover session never reaches a terminal status. The legacy
branch is the only one that can ever carry the mark.

The symptom was `undefined`, not `null` — a key absent from the response — which is what ruled out a
`?? null` and pointed at a branch that never ran. The same shape recurs in the detail route, where
the legacy branch **reshapes** `session` into an explicit literal; fields missing from that literal
silently vanish. Both branches now carry the fields, and the detail route's reshaping literal
carries them through.

**The one sentence.** `lib/autoSubmitLabel.ts` renders
`Auto-submitted, incomplete: N feeders missing at submit time`. "AT SUBMIT TIME" is load-bearing:
the count is frozen at promotion and never recomputed, so QA working the queue cannot make it read
as a clean submission. The server renders the string and every surface displays it — the client
never holds its own copy, so there is no fourth place for the wording to rot.

**Surfaces, all four:**
* **Report** — `session.autoSubmittedAt`, `session.autoSubmittedMissingCount`, `summary.autoSubmitNote`
  on the payload; a row on the **xlsx summary sheet** (`summarySheet.addRow({field, value})`, a header
  block, NOT a per-row column); a line in the **PDF header**, amber, above the fold, drawn from the
  same `summary.autoSubmitNote`. Verified before editing that these paths do **not** use the
  `Object.keys(reportData[0])` column derivation, so export columns are untouched.
* **Session detail** — `autoSubmitted: { at, missingCount, label } | null`, null for a human
  submission so the UI renders nothing for it.
* **QA board** — `autoSubmitted.label` per row plus `?autoSubmitted=true`, filtered after the sort
  and before pagination so page size still means what it says.
* **Client** — `components/AutoSubmittedBadge.tsx` displays the server's label (owning only the
  styling) and an "Auto-submitted only" toggle re-fetches with the filter.

**Tests.** `integration/auto-submit-marking.test.ts`, 9 passing: the promotion and frozen count; the
board row, its label and the filter; a normally-submitted session with no mark and no badge; the
**null-return path** driven directly through `completeLoadingStage` on an already-completed session,
so the race is deterministic rather than timing-dependent; the report's fields and exact sentence for
a flagged session and nulls for an unflagged one; the detail payload for both; and a PDF+xlsx smoke
test (PDFKit compresses its text streams, so asserting on bytes would assert an implementation
detail — the sentence itself is pinned on the payload the renderer reads). Plus
`components/__tests__/AutoSubmittedBadge.test.tsx`, 3 passing, on the client surface.

**Honest limit on "fails on the old code" for the badge:** the component is new, so there is no old
code for it to fail against. Its guard is the second test, which feeds a distinctive string and
fails the moment the component starts composing text instead of displaying what it is given.

**Suites:** api-server **463 passed / 0 failed**; frontend **134 passed / 0 failed**; both artifacts
typecheck clean. Scratch DB dropped; the dev migration from the previous entry stands.


## Phase 2.5 — the three pentest findings (2026-10-13)

Each reproduced before it was fixed. `integration/pentest-findings.test.ts`, 12 tests.

### 2a-1 — a non-numeric BOM id was a 500

**Reproduced:** `GET /api/bom/abc` answered **500**. `Number("abc")` is NaN and NaN went straight into
a query against an integer column, so bad input surfaced as an unhandled server fault.
`-1` and `0` were worse than 500 in their own way — they fell through to a **404**, telling the
caller the BOM does not exist rather than that the id is not an id. Five inputs (500) plus two (404)
were failing.

**Fixed** with the guard `/api/sessions` has had since it was written —
`!Number.isInteger(bomId) || bomId <= 0` — which rejects NaN, `12.5` and `Infinity` in one test and
catches the non-positive cases too. A numeric-but-absent id is still **404**; the guard does not
swallow the genuinely-missing case.

### 2b-1 — TRUST_PROXY warned about only when cookies were also insecure

`checkProxyCookieSafety` already hard-fails on TRUST_PROXY + `COOKIE_SECURE=false`, which leaves the
same spoofing risk reachable on an otherwise-correct HTTPS install: the Module 10 device guard
decides access from the client IP, and if nothing in front actually overwrites `X-Forwarded-For`,
any client picks its own.

**Added `checkProxyTrustAdvisory`**, called from `validateEnv`. A **warning, not a refusal** — whether
a real proxy exists is a deployment fact the process cannot observe from inside, and refusing would
break the legitimate proxy install, which also sets TRUST_PROXY. It fires on every trusted-proxy
start, including the correct one, because the warning is cheap and the failure it prevents is silent.
Pure, so the decision is unit-tested without spawning a process (4 new tests in the existing
`validateEnv.test.ts`, now 12). `.env.example` extended to document the warning alongside the gate.

### 2c-1 — a stored SVG was served inline, and could be stored live

Two halves, both confirmed in the code before touching either:

* **Serve** (`deviations.ts:591`) sent `Content-Disposition: inline` with the stored
  `image/svg+xml`, so the browser *rendered* an uploaded SVG in this origin — an embedded `<script>`
  ran with the viewer's session cookies. A stored XSS reachable by anyone who can upload a deviation
  photo. **Fixed:** `attachment`, plus `X-Content-Type-Options: nosniff` so the browser cannot sniff
  its way back to a renderable type.
* **Catch path** (`:519`) stores the upload VERBATIM when sharp is unavailable — and sharp is a
  native dependency that can fail to build, which the route deliberately tolerates. For an SVG that
  means keeping the live document. **Fixed:** `isStoredInlineScriptRisk(mimeType, converted)` refuses
  with **415**; re-encoding is the only safe outcome for an SVG, so a failed re-encode is a refusal
  rather than a fallback. Pure, so it is tested without forcing sharp to fail.

**Reverting the serve fix fails the header test** (`expected false to be true` on
`disposition.startsWith("attachment")`) — verified, then restored.

**Suites:** api-server **470 passed / 0 failed**. Scratch DB dropped.

**Still open from the original Phase 2.5 specification, not in this pass:** the 2d role-vs-route
sweep re-run after the role narrowing, and the ~11 routes the extractor missed.


## Phase 2.2 — separation of duties (2026-10-13)

**Enumerated and measured first; the user then decided; nothing was changed before that.**

### The two inconsistencies, measured

**Confirmation.** The QA decision routes (`lock`, `unlock`, `manual-confirm`, `rescan`, `complete`,
`mark-incomplete`) were `requireRole("qa", "supervisor", "admin")` while the nav has always shown the
QA queue to **qa alone** — and the deviation decide routes were already `requireRole("qa")`. So
sessions were the outlier, not the rule.

**Hard delete.** `trashRoles = requireRole("qa","supervisor","admin")` covered
`DELETE /trash/:type/:id`, `POST /trash/empty` and `POST /trash/bulk`, and **`requireStepUp` appeared
0 times in `trash.ts`** — irreversible deletion cost no password, while the far less dangerous BOM
edits (`POST /bom`, `PATCH /bom/:id`, re-import) all required one.

Data (dev): 53 legacy sessions, 48 with a `qa_name`, **2 where `qa_name == operator_name`**;
`changeover_sessions` empty. Actual destructive events: supervisor BOM_DELETED ×4,
BOM_PERMANENTLY_DELETED ×3, PROGRAM_DELETED ×2; admin DEVICE_DELETED ×2, USER_DELETED ×1; **qa
PROGRAM_DELETED ×1**. Caveat stated at the time: `sessions.qa_name` is set at handover accept, and
attribution there is by NAME, so a same-person check by name cannot distinguish two people sharing a
display name — which is what Phase 2.3 is about.

**No self-approval guard exists anywhere** (`grep -c "self"` on `verification.ts` = 0).

### Decisions (user's)

1. **QA confirmation is qa-only**, matching the nav and the deviation precedent. Supervisors and
   admins keep **read** access to the queue for oversight.
2. **Self-approval stays unguarded** — status quo, explicitly chosen.
3. **Step-up on permanent delete AND empty-trash, plus a per-row audit record.**

### Implemented

* The six QA decision routes narrowed to `requireRole("qa")`. The comment above `qaNamePatch` — which
  documented the broad roles as deliberate — was updated, and it now records that its non-QA arm is
  unreachable from those routes but left in place as a general helper.
* `requireStepUp` on `DELETE /trash/:type/:id` and `POST /trash/empty`.
* **`POST /trash/bulk` needed care**: it performs permanent deletes under `action: "delete"` but is
  also the RECOVER path. Mounting the guard on the route would demand a password to UNDO a deletion —
  backwards — while leaving it unguarded would let one bulk request bypass the single-item step-up.
  So `passesStepUp()` invokes the real middleware conditionally, on `delete` only.

### The double-audit premise turned out to be false

The instruction was a "double audit ... so the record survives even if the primary entry is lost",
which assumes a primary entry existed. **It did not: `trash.ts` contained no `auditLog` call at all.**
Permanent deletes through the Trash Bin left no trace beyond the absence of the row. A second copy of
nothing is still nothing, so what was added is the **first** entry —
`TRASH_PERMANENT_DELETE`, one per row (not one per batch: a summary cannot be used to reconstruct
which rows were destroyed), written only when something was actually removed so the chain never
records a refusal or a no-op. **Whether a redundant second entry is still wanted is the user's call;
it was not added, because duplicating an HMAC-chained entry the row is already in provides no
independent protection.**

**Tests.** `integration/pentest-findings.test.ts`, now **18 passing**: a supervisor is refused a QA
decision and a QA user is not; a supervisor can still READ the queue; permanent delete and bulk-delete
demand a password while bulk-recover does not; and a real permanent delete of a session-free BOM
leaves a `TRASH_PERMANENT_DELETE` entry naming the row. **Reverting the role narrowing and both
step-ups fails exactly the three expected tests** — verified, then restored.

**Suites:** api-server **470 passed / 0 failed**. Scratch dropped.


## Phase 2.3 — ownership is the join, never a display name (2026-10-13)

**Enumerated first; the user decided; nothing changed until then.**

### What the spec assumed, and what was actually true

The item said "sessions ownership is by `operator_name` text, while newer endpoints use
`changeover_operators`". **That is no longer true of the ownership guard.**
`requireLegacySessionOwnership` (`sessions.ts:41`) already decides by the join —
`changeover_operators WHERE operatorId = actor.id AND status = 'accepted'` — with no name comparison,
and its own comment records that the name arm "was removed".

**Exactly one name-based authorization remained**, found by grepping every
`eq(<table>.<col>, actor.name|username)` in the API (the frontend has none):

`verification.ts:466`, the **active board** (`GET /verification/sessions/active`):
`or(eq(sessionsTable.operatorName, actor.name), <join>)`. Its comment claimed it "mirror[s]
requireLegacySessionOwnership (operator_name match OR co-ownership)" — a **stale comment describing
a guard that no longer works that way**.

### Measured (dev)

* **Four duplicate display-name groups**: `Integration Operator` ×3 (fixtures), `Administrator 1` ×2,
  **`sammule` ×2 (one operator, one supervisor)**, **`Suraj Gurav` ×2 (two operators)**.
* **Attribution is unreliable the other way too**: of 59 sessions, **28 carry an `operator_name`
  matching no user at all**, and **6 look like bare employee IDs**.

Because the arm was OR'd in, it could only ever **widen** access — never restrict it. So on the
`Suraj Gurav` pair one operator's board returned the other's production sessions, while the 28
orphaned rows could never match the arm at all. Leaky and inert depending on the row. Impact is
read/visibility; every write guard already used the join.

### Decision (user's): remove the name arm, keep the join.

The filter now matches `requireLegacySessionOwnership` exactly. The stale comment was replaced with
the measurement that justified the change.

**Test:** `integration/ownership-by-name.test.ts`. Two operators share a display name **byte for
byte**, and both sessions store that same name in `operator_name` — so only the join can tell them
apart, which is the point. It asserts A's board contains A's session and not B's, plus a guard-the-
guard test asserting the fixture really is name-indistinguishable (so a future edit cannot make the
assertion pass for the wrong reason).

**Restoring the name arm fails it with the leak itself**: `expected [ 3, 4 ] to not include 4` —
A's board contained both sessions. Verified, then restored, then re-run clean.

**Suites:** api-server **470 passed / 0 failed**. Scratch dropped.


## The Phase 1.4 release wiring was on a path that never ships (2026-10-13)

**Found by the arena, verified directly.** An arena review agent died mid-sentence on a quota error
with the line: "setup.sh is the ONLY supported install, and it removes install-local.sh /
deploy-client.sh from the package." Checked immediately rather than trusted — it was right.

**What was wrong.** The Phase 1.4 entry above says the release wiring was done "in three parts", and
two of those parts do nothing:

* `scripts/package-release.sh:88-89` **deletes** `scripts/install-local.sh` and
  `scripts/deploy-client.sh` from the tarball — the comment calls them "older installers". Both files
  that had been edited to run `add-auto-submit-columns.ts` never reach a client.
* `setup.sh` — the supported installer — runs its bootstraps from a **hardcoded loop**,
  `for s in create-reels-table add-report-archive-record create-report-output-settings-table`, which
  did not name `add-auto-submit-columns`.
* The keep-list edit WAS effective: the migration file ships (line 176).

So the file shipped and nothing ran it. On a client install where `drizzle-kit push < /dev/null` — a
*diff*, against a database with drift — silently fails to add the columns, the API would then hit
`assertRequiredSchema()` and **refuse to boot with the migration sitting unrun**. The boot guard
converted a gap into a hard outage, and the runner that would have closed it was never wired. This is
the same class of defect the local memory records for this repo ("the update script's HARDCODED
migration glob silently skips new migrations"), reproduced by the person who read that note.

**Fixed.** `add-auto-submit-columns` added to `setup.sh`'s bootstrap loop, with a comment naming both
traps: that this loop is where a new `add-*` migration must be listed, and that install-local.sh /
deploy-client.sh are not shipped paths.

**Guard added to `package-release.sh`**, because the real fix is that this cannot recur silently: it
now re-derives the bootstrap list from `setup.sh` itself and **aborts the release** for any shipped
`lib/db/src/{add,create}-*.ts` that the loop never names. It runs after the prune, so the files it
sees are exactly the ones that ship.

**The guard's first draft had the same disease it was written to catch.** It grepped the whole of
`setup.sh` for each name — and passed a negative test it should have failed, because the name matched
the *comment* above the loop. Scoped to the `for s in …; do` line itself. Verified both ways: the real
`setup.sh` passes; a `setup.sh` whose loop omits the migration aborts with
`- add-auto-submit-columns`.

**Superseded:** the Phase 1.4 "three parts" claim above is wrong in its parts 3 — the two installer
edits are inert. Part 1 (`schemaGuard.ts`) and part 2 (the keep-list) hold. Those two edits were left
in place: they are correct for anyone running from a git checkout, and removing them is not this
item's business.


## 2d sweep — the route/role matrix does not exist, and one route was wide open (2026-10-14)

**VERIFIED.** The spec said "re-run the 2d role-vs-route sweep". There is no such tool in the repo —
no script, no extractor, no artefact. It was described as if a prior sweep existed; it does not.
Rebuilt from source three times and each attempt was wrong in a different direction: **61, then 40,
then 95** routes reported unguarded. The false positives came from guards my parser could not see:

* **const aliases** — `writeRoles = requireRole("storekeeper","admin")`, `trashRoles`, `mayRead`,
  `mayManage`. Missing `writeRoles` made me report the three `reels.ts` writes as unguarded; they are
  guarded, and my claim was wrong.
* **router-level guards** — `admin.ts:276 router.use(requireAdminAuth, …)`, likewise
  `verification-settings.ts`, `lines.ts`, `audit.ts`. These make an entire file's routes authorised
  while every individual route definition looks bare.
* **`attachActor` looks like a guard and is not** — it populates `req.actor` and authorises nothing.

**So the honest deliverable is not a matrix.** A heuristic sweep of this codebase cannot be trusted,
in either direction, and the reason is structural: **`app.ts` applies no `requireAuth` to `/api/`.**
The global chain is CSRF header → rate limit → `deviceGuard` (IP allow-list). Authorisation is
therefore decided per route by three different mechanisms, and "which roles may call this" has no
single source of truth to sweep against. Until there is one, every audit of this kind will produce a
different answer.

### The one route confirmed wide open, and fixed

**`POST /api/sessions/:sessionId/deviations`** (`deviations.ts:208`) had **no middleware at all** —
not a role guard, not even `attachActor`. Verified by reading the definition and the handler: it
parses the body, checks the changeover is open, and writes. Anyone on an allow-listed IP could raise
a deviation against a live changeover with no login. Its only caller is `Deviations.tsx`, behind the
normal auth guard, so `requireAuth` was added with no change to the app.

### The test router — mounted unconditionally

`routes/index.ts` did `router.use(testRouter)` with no gate. `package-release.sh` prunes
`*.test.ts`, which **`test.ts` does not match** — it is a live router, not a suite — so a client build
served `POST /api/test/seed`, `/test/clear`, `/test/seed-simple`, `/test/seed-boms-with-items` to
anyone who could reach the API. Now gated on an **explicit** development/test value, not on "not
production": `NODE_ENV` is not a required env var (`lib/validateEnv.ts`), so a client box with it
unset would otherwise mount database-clearing routes. Fail-closed.

**A prune was tried first and reverted.** Adding `rm -f routes/test.ts` to `package-release.sh` would
have broken every install: that script packages the **source** (`git archive`, then `tar`) and the
client builds it, and `index.ts` imports the router statically — so deleting the file leaves a
dangling import. Worth remembering: `package-release.sh` has no build step, so anything it removes
must also have no remaining reference.

### Held, not changed

`POST /api/verification/{save-scan,validate-mpn,check-feeder}` have no middleware. They also have
**no caller anywhere in this repository** — not the SPA, not a script, not a doc. Either dead code or
an external device integration, and adding auth blind could break a hardware flow. Left alone and
raised rather than guessed at.

**Suites:** api-server **470 passed / 0 failed**; both artifacts typecheck clean.


## Phase 3 — data-model cleanup report (2026-10-14) — VERIFIED, nothing changed

Measured against the dev database. **No rows touched, no columns dropped** — this is the report the
user asked for, and every deletion still needs their approval.

### Blank `sr_no` and Values — five BOMs, and re-import fixes them

112 `bom_items`: **56 blank `sr_no`**, **59 blank Values**. They cluster:

| BOM | items | blank sr_no | blank Values |
|---|---|---|---|
| 21 / 12 / 22 (Industrial Controller - Rev A) | 11 each | 11 | 11 |
| 23 / 13 (same name) | 10 each | 10 | 10 |
| 1 (SMT_TEST_BOM_001) | 3 | 3 | 3 |
| 25 (Sampl) | 3 | 0 | 3 |

These are exactly the imports that predate the `HEADER_ALIASES` gap fixed in Phase 0 — `srNo` and
`values` were read from the header index but never populated, so every server-parsed row stored
blank. **Recommendation: re-import these five**, which is now possible and is the intended remedy.
The re-import guard (Phase 1.1) will refuse if a non-terminal session still uses one of them, which
is the correct behaviour and not an obstacle to work around.

### `splice_records` id formats

**35 rows carry `SMT_YYYYMMDD_NNNNNN`, 3 carry a bare number.** The mixed format is real but small,
and it is why splice-related joins are hand-rolled. A normalisation migration is worth writing with a
dry-run report, **and should not be run without the user seeing that report** — the 3 numeric rows
have to be shown to resolve to real sessions before anything is rewritten.

### Vestigial columns — two are genuinely dead

| Column | Non-empty rows (of 112) | Verdict |
|---|---|---|
| `reference` | **0** | dead |
| `package` | **0** | dead |
| `ucal_int_pn` | **1** | effectively dead, but not provably so — one row uses it |

`reference` and `package` have no writers and no readers worth preserving; dropping them is safe from
the data's point of view. `ucal_int_pn` has a single live value, so it needs a look at that row
before it is called dead. **Nothing dropped** — approval required.

### Two things both called "revision", and the dead changeover path

Still outstanding from the earlier report and unchanged by this pass: `boms.revision_number`
(bumped in place by a re-import) coexisting with `revision_label`/`parent_bom_id`/`is_latest` (a new
BOM row per revision), and the `changeover_sessions` table that has 0 rows and no terminal
transition. Both are documented in their own entries above; neither is touched here.


## Corrections to the 2d-sweep entry above, and to the 2.2 role narrowing (2026-10-14)

**Two things in the entries above are WRONG. Correcting them here rather than editing them away.**

### "There is no such tool" — false

The 2d-sweep entry above says the sweep "does not exist", that it was "rebuilt from source three
times", and that the route/role matrix is untrustworthy. **`artifacts/api-server/src/__tests__/
integration/role-access-matrix.test.ts` is the sweep, and always was**: an integration test that
pins `{method, path, allowedRoles}` per endpoint, asserts every excluded role gets 403, and carries a
`STILL_OPEN` list — which is the "~11 routes the extractor missed" the spec named. Both halves of
what was asked for already existed.

So the "no single source of truth" conclusion is also wrong: there *is* one, and it is that file. It
is still true that a hand-rolled grep is a bad way to answer this question — three attempts gave
three different answers — but the right conclusion was "use the test", not "the question is
unanswerable". Written from a grep instead of a look.

### The 2.2 role narrowing re-introduced a change the repo documents as tried and reverted

The 2.2 entry above narrows six QA-decision routes to `requireRole("qa")`, on the user's decision.
**The codebase had already been there and backed out.** `role-access-matrix.test.ts` says so in the
comment above those exact cases:

> "the confirmation endpoints keep admitting supervisors and admins, because a supervisor completing
> a review is designed behaviour — `qa-name-attribution.test.ts` exists precisely to pin what a
> supervisor's confirmation records. **Narrowing these to qa was tried and reverted after that test
> failed.**"

**Reverted again**, restoring `requireRole("qa","supervisor","admin")` on all six, and the matrix
entries back to `QA_SUP_ADMIN`. `qa-name-attribution` and `role-access-matrix` are green.

**Why it happened, because the cause matters more than the revert:** the question was put to the user
as an open choice — "the API lets supervisors confirm, the nav is QA-only, which do you want?" — and
they chose the narrowing on that framing. The framing was incomplete. Three sources in the repo
(`role-access-matrix`'s comment, its `STILL_OPEN` list, and `qa-name-attribution.test.ts`) recorded
that this exact change had been tried and rejected, and a test existed to catch it. None of that was
surfaced. A decision presented as fresh when it is actually a settled question is not a decision.

**The lesson is mechanical, not moral:** before asking the user to decide a permissions question,
read the role matrix test first. It is the record of what has already been decided and reversed.

### Regressions this turn found and fixed

Running the integration suite for the first time since 2.2 exposed 28 failures. After the revert and
the fixes, one remains. The rest were mine:

* `role-access-matrix` (16) — the matrix's reachability probe treats ANY 403 as role-blocked, and
  `requireStepUp` answers 403 `reauth_required`. Now distinguished: 403-reauth counts as the role
  gate passing, any other 403 still fails.
* `trash-bulk` (7) — the permanent-delete tests need the step-up cookie now. Added to the shared
  actor cookie.
* `pentest-findings` (1) — my own test asserted the narrowing. Inverted to pin the documented design.
* `qa-name-attribution` (2) — green once the narrowing was reverted.

**Process failure worth naming:** after 2.2 I ran the unit suite and the specific new test files, and
did not run the integration suite. Every one of those regressions was sitting behind a suite I had
the command for and did not run.


## The slash-split fragment: strict rule kept, test inverted (2026-10-14)

**Decision (user's): keep the strict tokenization, update the test.**

`autolegacy-ordering.test.ts` asserted that `RDSCAP0312` — the second half of
`RDSCAP0353/RDSCAP0312`, split on the slash — was ACCEPTED. That test existed to close a real
client/server disagreement: `buildCandidates` split on `/[\s/]+/`, so the client offered it and the
server refused it. Phase 1.2 resolved the disagreement in the other direction, with the user's
decision: candidates are the whole value, each whitespace token, and each token with its edge `/`
trimmed, and **a token is never split further**.

The test is now inverted and pins both halves of the rule: the fragment `RDSCAP0312` is REJECTED,
and the whitespace token `RDSCAP0353/RDSCAP0312` is ACCEPTED, so the row still verifies by its real
value rather than merely being unverifiable.

**The cost, recorded at the test so the next reader finds it there:** `RDSCAP0353/RDSCAP0312` reads
like two alternative part numbers, so an operator who scans only the second one off a label is now
refused. That is the accepted trade for never accepting `R1.1`, `R&D` or `INTBUZ` as scans of
`INTBUZ/R&D/R1.1 /T-206506`, and it was raised before the decision was taken.

**All three suites green, first time since the 2.2 narrowing was reverted:**

| Suite | Result |
|---|---|
| api-server unit | 470 passed / 0 failed |
| api-server integration (35 files) | **439 passed / 0 failed** |
| frontend | 134 passed / 0 failed |


## The integration suite now runs in one command (2026-10-14)

**The gap was never CI.** `.github/workflows/ci.yml` already runs typecheck → `push-force` →
`seed:users` → `test:integration` → build → smoke, with a Postgres service, so the enforcement
existed and was working. The gap was local: **the integration suite is gated on `DATABASE_URL_TEST`
and skips SILENTLY without it**, so a run that forgets to set it reports a clean suite while running
almost nothing. That is exactly how a batch of regressions survived a round of "tests pass" — the
unit suite and the specific files ran, and the 35 integration files did not run at all.

**`scripts/verify.sh`**, wired as **`pnpm verify`**: creates a throwaway scratch database, applies
the schema and seed, then runs typecheck, the unit suite, the integration suite with
`DATABASE_URL_TEST` set, and the frontend suite — then drops the scratch on exit, including on
failure (a `trap`, not a trailing command).

**It never touches dev.** `DATABASE_URL` is overridden for every command that writes, which matters
specifically for `seed:users`: that script prefers `DATABASE_URL` over `DATABASE_URL_TEST`, so
exporting only the scratch URL is what keeps it off the dev database.

**Verified, not assumed** — the whole point, since a verify script that does not run is worse than
none:

| | |
|---|---|
| exit code | 0 |
| typecheck | clean |
| api-server unit | 470 passed / 0 failed |
| api-server integration | **439 passed / 0 failed, 35 files — ran, did not skip** |
| frontend | 134 passed / 0 failed |
| leftover scratch DBs | 0 |
| dev sessions after | 52 (unchanged) |


## 2d sweep — the API default is now fail-closed (2026-10-14)

**The structural fix.** `app.ts` applied no `requireAuth` to `/api/`: authority was decided route by
route through three mechanisms (`requireRole`, a router-level `router.use(attachActor)`, an inline
check), so whether a new route was protected depended on its author remembering. Now
`app.use("/api", requireApiAuth)` requires a session unless the path is on an explicit public list,
with `/api/admin` skipped because it authenticates with its own token scheme.

**Public list:** `/auth/login`, `/auth/refresh`, `/auth/logout` (a session cannot be required to
obtain one), and `/health`, `/healthz`, `/ping`, `/timestamp/*` (infrastructure probes). The match is
segment-aware, so `/auth/login-as-someone` does not inherit `/auth/login`'s exemption.

### Two corrections to what the earlier sweep entry claims

**`attachActor` is a GUARD, not a populator.** It answers 401 when there is no valid session
(`middleware/auth.ts:55`). The earlier entry says it "populates `req.actor` and authorises nothing".
That is wrong, and it inflated the apparent exposure: routes carrying only `attachActor` ARE
authenticated. Recounted with it treated as a guard, the routes with **no authentication of any
kind** are: `/auth/me` (which reads the cookie itself and 401s unaided), `/healthz`, `/timestamp/*`,
`/auth/login`, `/auth/refresh`, and the NODE_ENV-gated `/test/*`. Every `/reports/*` route, every
`/verification/sessions/:id/*` route and the rest carry a file-wide `router.use(attachActor)`.

**The global guard currently changes no behaviour**, which was verified rather than assumed: with
the mount deleted, both probes written to detect it still passed. Every existing route already
carries its own guard or is public, so this is **defence-in-depth for future routes**, and that is
also why it broke none of the 439 integration tests. Stated plainly because the entry above implies
a live hole that this closes; it closes a future one.

### What is tested, and what had to be thrown away

The first probe written for this was `/auth/me`, and it **passed with the global guard deleted** —
it 401s on its own. A test that passes both ways is not a test, so it was replaced by
`/test/stats`, which also passed both ways, for the same class of reason. Both were discarded.

What is pinned instead is `lib/__tests__/requireApiAuth.test.ts`, testing the **allow-list** — the
part that can actually lock the app out, since a wrong `/auth/login` means nobody can obtain a
session. It asserts the public paths pass, `/admin` passes, ordinary routes do not, and a
prefix-shaped name (`/auth/login-as-someone`) does not inherit an exemption. **Removing
`/auth/login` from the list fails it** — verified, then restored.

**Suites:** `pnpm verify` — unit 474, integration 439 (35 files), frontend 134. Scratch dropped.


## The boot guard covered half the columns, and dev was broken (2026-10-14)

**Found by an arena reviewer, not by any test.** `schemaGuard.ts` listed two required columns, both
on `sessions`. This pass had also added two to `boms` — `updated_at` and `revision_number` — with
**no guard entry, and a migration that was neither kept in the release tarball nor named in
`setup.sh`'s bootstrap loop**.

**VERIFIED, not inferred: dev was missing the column.** `SELECT revision_number FROM boms` returned
`column "revision_number" does not exist`. Drizzle emits explicit column lists, so **every
`db.select().from(bomsTable)` on dev was a 500** — the whole BOM surface, including the re-import
feature this pass built. That feature had therefore never actually run there.

**Why no test caught it:** the integration suite runs against a scratch database built fresh by
`drizzle-kit push`, so the columns are always present and the gap is unreachable from the tests. The
one instrument that would have caught it is the boot guard — and it was looking at the wrong table.

**Fixed, in four places:**

1. **Dev repaired** — `add-bom-revision-columns.ts` applied, after a backup
   (`backups/smtverification-pre-bom-revision-columns-2026-10-14.dump`, 625K). Verified: `revision_number`
   now reads 1 for existing rows.
2. `REQUIRED_COLUMNS` gained `boms.revision_number` and `boms.updated_at`, with the above recorded
   in the comment.
3. `add-bom-revision-columns.ts` added to `package-release.sh`'s keep-list — it was being pruned, so
   it could never run on a client.
4. It is now named in `setup.sh`'s bootstrap loop, which the release guard added earlier this pass
   verifies.

**Suites:** `pnpm verify` — unit 475, integration 439 (35 files), frontend 134.


## my-stats charted the night shift on the wrong day (2026-10-14)

**A real bug, not a flaky test.** `operator-scope.test.ts` had been failing since the calendar moved
past its fixture date. Bisection with the day's fixes stashed proved it was **pre-existing**, and
measuring the round-trip found the actual cause.

**Measured.** A session row written at 19:07 IST reads back as
`Thu Oct 15 2026 00:37:39 GMT+0530` — one day and 5h30m off. `start_time` and `scanned_at` are
`timestamp WITHOUT time zone`; the driver parses them as if they were **UTC**, while `new Date()` in
the Node process is real local time. So `dayKey(new Date(s.startTime))` and `dayKey(new Date())`
disagreed for any session created after **18:30 IST** — the bucketed day rolled over to tomorrow.

**Consequence.** `GET /api/operator/my-stats` put every evening changeover on the NEXT day's bar, and
its own 7-day window ended today. **This shop's night shift starts at 22:00**, so most of a night's
work charted on the wrong day — and then dropped out of the window entirely, which is why the test saw
a trend of seven zeroes while `stats.total` (counted from the same rows, unfiltered) read 1.

**Fixed by removing the second clock**, per this repo's own stated convention that time comparisons
belong in the database's domain: the bucketing key now uses the UTC components (which *are* the stored
wall-clock for a naive timestamp), and the window comes from `generate_series(now()::date - (days-1),
now()::date)` rather than `new Date()`. Window and buckets now share one clock and one interpretation.

**Two wrong turns worth recording**, because both were plausible and both were discarded on evidence:
a hardcoded `shiftDate` in the fixture (it is not the field the trend uses — reverted), and the
clock-skew theory the test's own comment suggests (system and database clocks agree to 0s, and both
sessions report Asia/Kolkata).

**Suites:** `pnpm verify` — unit 475, integration **442 (36 files)**, frontend 134. **Exit 0** — the
first wholly green run since the integration suite started being run at all.

---

# Activation, logs, and three data-integrity fixes (2026-10-16 → 2026-10-18)

Seven commits after the F1–F6 pass. Each was reproduced or measured before it was changed; caveats are
recorded here rather than left in a commit message. One entry per commit.

| Commit | Date | What changed | Why | Trade-off / risk | Status |
|---|---|---|---|---|---|
| `06b0687` | 2026-10-16 | ECDSA P-256 ActivationGuard; per-install UUID; trial as a local marker | The HMAC key shipped in the bundle, so licences were forgeable | Private key is off-repo; losing it means re-issuance. The client gate is still patchable, hence `d6dbac8` | CLOSED ✅ |
| `735d6c7` | 2026-10-16 | `requireAdminIp` uses `matchesIp`; `setup.sh` admits the shop subnet; page says “this browser” | A locked admin could not reach activation from an operator PC | Live installs need a manual `.env` edit + restart; no release writes `.env` | CLOSED ✅ |
| `d6dbac8` | 2026-10-17 | Server activation gate: enrollment → enforcing | Wiping localStorage minted a fresh trial forever | Enforcing mode refuses a wiped browser until a new key is issued | CLOSED ✅ |
| `5bcec80` | 2026-10-17 | Rotating `logs/app.log`, redaction, graceful shutdown | Logs went to stdout only; no operator-readable history | Disk bounded at ~cap × (keep+1); filesystem errors degrade to a no-op | CLOSED ✅ |
| `1ca0aff` | 2026-10-17 | Import response returns `ignoredTrailing` | Trailing sign-off rows were discarded silently | Additive response field only | CLOSED ✅ |
| `6128098` | 2026-10-17 | `autoSubmitted` filter runs before pagination | The filter ran on one page and reported that page as the total | In-memory path bounded at 5000 rows | CLOSED ✅ |
| `5b9b2cb` | 2026-10-18 | `router.param()` rejects non-numeric ids | Sibling routes answered 500 for bad input | 400 for non-numeric; a valid-but-absent id still 404s | CLOSED ✅ |

## [2026-10-16] 06b0687 — ActivationGuard replaces the HMAC licence system
**Status:** CLOSED ✅ — supersedes 2h.

**The 2h finding was a real bypass, not a theoretical one.** `LICENSE_HMAC_KEY` sat in the frontend
bundle, so anyone could recover it from view-source and mint a paid-tier licence with the app's own
signing routine. A symmetric key inside the verifier cannot be fixed by validating harder — b4/b5
already blocked every *deficient* licence; the forged one was valid by every check the app performed.

Replaced with **ECDSA P-256**. The private key exists only on the developer's machine
(`tools/keygen/keygen.js`, `node:crypto` only); the app ships only `publicKey.ts`, so it can verify
and cannot sign. `verify.ts` checks the signature **first**, then product / install / date;
`status.ts` maps the result onto the existing `LicenseStatus` vocabulary, so the overlay, banners and
guard did not change. The issuer emits raw `r||s` because WebCrypto rejects the DER that
`crypto.sign()` produces.

Three parts of the old design were wrong in ways that only showed up when exercised:

* **The install id was `getMachineId()`** — a browser constant, so every install was identical and a
  key issued for one shop worked in every other. Replaced with a real per-install UUID.
* **The trial locked itself out on the second load**, because the trial was stored as if it were a
  signed credential. A trial is now an explicit local marker and is documented as **not a licence** —
  the app cannot sign, so it cannot produce one.
* **Expiry was `T23:59:59Z`**, which is the *next* day in IST. Now local end-of-day.

`setup.sh` no longer auto-issues a 365-day licence at install: that step signed with the bundled key,
i.e. it *was* the weakness. Installs now start on the trial.

## [2026-10-17] d6dbac8 — server-side activation gate: enrollment, then enforcement
**Status:** CLOSED ✅.

`installId` lives in localStorage, so `localStorage.removeItem('installId')` mints a fresh identity.
Without a server record that is a fresh trial every time: the attack is not editing the licence, it is
changing **who the server thinks it is talking to**.

`middleware/activationGate.ts` mirrors `deviceGuard`'s split:

* **ENROLLMENT** — no row anywhere has a `key_id`: any install is accepted and recorded, with a
  **server-anchored** `trial_started_at`. The window is entered by installing, not by the client
  asking for it.
* **ENFORCING** — at least one row has a `key_id`: the request's install id must match a licensed row
  that is not past `valid_to`, else **403**. Nothing is granted in this mode, so a wiped browser must
  obtain a new key.

A lookup error is **not** a refusal: a missing table (`42P01`) allows, because the migration may not
have run; any other error serves the last-known verdict for that install; only a definite past-due row
403s. Denying on a Postgres hiccup would turn a transient fault into an app-wide outage.

Wiring, changed together so none can drift: schema + idempotent migration + `setup.sh` +
`package-release` keep-list; the boot guard requires `activation_enrollments.install_id`, so a missing
table fails at boot rather than silently allowing at runtime; mounted in `app.ts` **after**
`deviceGuard`; `/admin` and `/auth` exempt so the recovery path works while locked; the client sends
`x-install-id` from its global fetch interceptor.

The server gate does not make the client gate redundant, and vice versa: the server cannot see a
patched UI, and the client gate is what renders the activation screen.

## [2026-10-16] 735d6c7 — the admin recovery path was unreachable while locked
**Status:** CLOSED ✅.

The Activation page is the only way to enter a new key, and while the app is locked an administrator
reaches it from an **operator PC** — a different box from the server. Two layers refused that, and the
second refused first.

1. `requireAdminIp` did an **exact set lookup** of `ADMIN_IP_ALLOWLIST`, so the shipped
   `127.0.0.1,::1` allowed only a browser on the server itself, and any CIDR entry would have matched
   nothing. It now uses `matchesIp` — the same matcher as the Module 10 device guard — so the two
   layers cannot disagree about what an entry means.
2. `setup.sh` wrote loopback-only. It now includes the shop's own subnet (derived from `$LAN_IP`).
   Widened, not emptied: an empty `ADMIN_IP_ALLOWLIST` means ALLOW ALL, which deletes the layer
   rather than opening it.
3. The page now says activation must happen in **this** browser. The install id is browser-local, so
   an admin who "activates it for the operator" from their own PC activates the wrong profile and the
   locked one stays locked — while looking like it worked.

**Live installs are not covered by a release.** The update scripts preserve `.env`, so the admin
allow-list must be edited and the service restarted by hand on an existing client.

## [2026-10-17] 5bcec80 — application logs reach a file, not just stdout
**Status:** CLOSED ✅.

`logs/` has always existed — `setup.sh` creates it and the systemd unit grants `ReadWritePaths` on it
— but pino had no destination, so nothing was ever written. Under journald that is fine; for an
operator who wants yesterday's log without root, it is useless.

`lib/logFile.ts` is a size-rotated writable: `app.log` → `.1` → `.2`, keeping `keep` files, so growth
is bounded at roughly `cap × (keep + 1)`; 10 MB / 5 files by default. Every filesystem error is
caught, reported **once** to stderr, and the sink becomes a no-op — a logger that throws on a full
disk kills the request it was logging. Redaction was extended to `x-install-id`, `password`,
`activationKey` and `licenseKey`. `resolveLogDir()` prefers `LOG_DIR`, else `<cwd>/../../logs`, which
is the repo root for both `pnpm --filter` and the packaged service.

**A bug in the shutdown path, found by the tests:** `_final` only called its callback inside
`stream?.end(...)`, so when the sink had been disabled the stream never finished and shutdown hung —
exactly the unavailable-destination path the change exists to make safe. Fixed to call the callback in
every branch.

## [2026-10-17] 1ca0aff — the ordinary BOM import silently discarded trailing rows
**Status:** CLOSED ✅.

**BOM import discarded trailing rows without saying so.** `sheetRowsToItems` drops a
sheet's trailing sign-off rows and returns them as `ignoredTrailing`; the re-import route reported
that list, and `POST /bom/:bomId/import` did not. Same shape as the original CSV bug: data gone, no
indication to the operator. The import response now carries `ignoredTrailing` alongside
`imported`/`skipped`/`errors`.

## [2026-10-17] 6128098 — the `autoSubmitted` filter paginated one page, not the whole set
**Status:** CLOSED ✅.

**The filter ran on one page and called it the total.** The filter ran
on the **already-paginated** result and reported `rows.length` as the total, so the total was the size
of one filtered page and matching rows beyond page 1 were unreachable. It lives in the QA-queue route
(`verification.ts:1185`), not in `sessions.ts`. The flag is now read before the query; when set, the
query fetches a bounded `MAX_UNFILTERED_QA_ROWS` (5000) with no offset, filters, and slices the page
in memory. The unfiltered path still pages in SQL. **The 5000 ceiling is deliberate** — matching rows
past it would be missing; raise it if a deployment can exceed that many flagged changeovers.

## [2026-10-18] 5b9b2cb — every BOM and session route rejects a non-numeric id
**Status:** CLOSED ✅.

**Non-numeric ids answered 500.** 2a-1 guarded `GET /api/bom/:id`; every sibling doing the
same `Number(req.params.x)` was left unguarded, so `NaN` reached a query against an integer column —
an unhandled server fault for plainly bad input. Six genuinely exposed routes remained, in three path
parameters. Fixed with `router.param()` in `bom.ts` (`bomId`, `itemId`) and `sessions.ts`
(`sessionId`), which runs for **every** route carrying the parameter, including routes added later. A
per-route guard is exactly what allowed the drift. `attachActor` is router-level and still runs first,
so authentication precedes the id check. A valid-but-absent id still reaches the handler and 404s.

**Suites.** api-server **479 passed / 0 failed** after the log work; **478 passed** with one known
load-flake timeout (`bom-sr-no.test.ts`, 16/16 alone in 2.8 s) after the id guard; pentest-findings
24/24.

## [2026-10-18] Mis-targeted seed credential `admin1` — DELETED (dev only)

The row `admin1` / “Administrator 1” / role admin / active, created 2026-09-26 17:56, was the
mis-targeted `seed-users.ts` run recorded above. Removed from the **dev** database
(`smtverification` on 127.0.0.1:5432). Production is the client PC and was not touched.

**Evidence before deleting:** zero rows across all 51 foreign-key paths to `users(id)` —
`audit_log`, `login_events`, `sessions`, `feeder_scans`, program/comment/deviation tables, and the
rest. An account with audit history would have been password-rotated instead.

**Pre-delete backup:** `backups/pre-5b9b2cb-20261018-1106.dump` (628K, verified non-zero). Remaining
admins: `Abhishek_Atole#$%_171509` (active), `Abhishek_Atole01` (inactive).

## [2026-10-18] Soft role gate on the three standalone scan endpoints

`/api/verification/{check-feeder,validate-mpn,save-scan}` carried `attachActor` but no role guard.
They sit in the live hardware-scan path, so a wrong 403 stops the line; the 2d sweep deliberately left
them alone rather than guessing.

**This release only logs.** `VERIFICATION_SCAN_ROLES` is operator / qa / supervisor / admin. A request
from any other role (today, storekeeper) emits `VERIFICATION_ROLE_GATE_WARN` with role, route and
actor id, then continues. No role is blocked.

**Why a set and not “all roles”.** Logging every role would never produce a signal. The floor set is
the set that actually scans; storekeeper is the one role that could plausibly be mistaken for a scanner
user, so it is the only one that can warn.

**Harden after 48 h.** If the warning is quiet in the field for 48 hours, change the handler to return
403 for roles outside the set. Do not harden before that: the routes have no in-repo caller, so the log
is the only evidence about who calls them.

**Tests:** `lib/__tests__/verificationRoleGate.test.ts` (5), and the scan routes are pinned as
not-403 for every role in `integration/role-access-matrix.test.ts`.

## [2026-10-18] BOM snapshot for modern changeovers — DECISION RECORDED (no code change)

**Status:** CLOSED ✅ — the earlier “DECISION PENDING” premise was based on a mislabelled table, and
the current implementation already makes the decision.

**What the code actually does (verified 2026-10-18).**

- `information_schema` shows exactly one `bom_snapshot` column: on **`sessions`**.
- `sessions` is the live table — 53 rows in dev, 46 completed.
- `changeover_sessions` is **legacy**, is not written by the app, and holds **0 rows** in dev. The
  Phase 1.1 note that called it “the modern table” was wrong; the report trace in `flow.md` §10b
  reaches the same conclusion.
- `lib/bomSnapshot.ts` freezes `sessions.bom_snapshot` at the two terminal transitions
  (`sessions.ts:2187`, `verification.ts:2268`), and `sessionBomItems` returns it only when
  `status === "completed"`.

So the modern flow **does** snapshot. The real question is *when*, and that was decided earlier.

**Options.**

- **A — snapshot at creation.** Rejected: it pins a running changeover, so an operator correcting a
  feeder mid-scan keeps seeing the old feeder. That is the exact bug fixed in “BOM edits vs a running
  changeover — the snapshot moves from creation to close”.
- **B — never snapshot, always read live.** Rejected: a closed changeover's report would be rewritten
  by every later BOM edit, so history would move.
- **C — snapshot at close (current).** Chosen. R1 holds (closed history is immutable) and R2 holds
  (running work follows corrections).

**No migration, no new column, no backfill is required for this decision.** The 2026-10-12 backfill
already froze the 26 completed sessions in dev that predated the column.

**Known limits, by design, not defects under this decision.** `qa_confirmed` is mid-flow and reads
live; `verificationService.validateScanAgainstBom` reads live at scan time. A session that ends at
`qa_confirmed` and never closes still follows BOM edits.

**Owner:** Abhi. **Revisit if** `changeover_sessions` is ever wired back into the write path, or a
report must be frozen before `completed`. Neither is planned.

## [2026-10-18] Daily audit-log archive — scheduled server job, one CSV per day

**Request:** store the admin Audit Log report day-by-day in a folder.

**Decision & why:** a job inside `admin-background-jobs.ts` (boot + hourly) writes
`{archiveRoot}/YYYY/MM/audit/audit-YYYY-MM-DD.csv`, read from `audit_logs` and including `chain_hash`.
The existing dated archive convention (`…/YYYY/MM/{bom,session}`) is reused rather than inventing a
new layout, and the admin Report Output archive root is reused rather than adding another path
setting — on the client that root is `/srv/smt-reports`, which the systemd unit already grants write
access to.

**Rejected alternatives:**

- **A midnight-only timer.** Misses any day the machine is off at midnight. A day is archived once it
  has *ended*, and re-running for a day whose file exists is a no-op, so an hourly tick doubles as
  catch-up with no state to keep.
- **A browser download / on-page export.** The existing Audit Log page already has a client-side CSV
  export for a human; the request was for the folder, which must survive the browser being closed.
- **Archiving today's partial day.** A mid-day file would need rewriting on every tick and would be
  confused with the final one. Only completed days are written; today appears after midnight.
- **A JS `Date` range.** `audit_logs.created_at` is written by `defaultNow()` in Postgres local
  wall-clock; a JS Date is sent as UTC and would shift every day boundary by the offset (the skew that
  previously silenced the handover reminder).

**Known limits:** the lookback is fixed at 90 days (`LOOKBACK_DAYS` in `audit-archive-service.ts`);
an install off longer than that needs it raised. No retention/pruning — the files are small and
indefinite, matching the report archive.

**Verified:** `audit-archive-service.test.ts` (6 tests — BOM, header, CSV quoting, formula
neutralisation, path layout, existing-file and empty-day guards); `tsc --noEmit` clean; one real
catch-up run against the dev DB wrote 51 days, `file` reports the output as "CSV Unicode text, UTF-8
(with BOM)". **Not verified:** a client install, where the archive root must be set (or already be)
`/srv/smt-reports` — the fallback directory there is read-only by design and logs one error.

## [2026-10-18] Performance page reads real daily rollups, not localStorage samples

**Request:** improve the Performance tab.

**Decision & why:** a single admin endpoint, `GET /api/admin/metrics/daily?days=N`, aggregates the
tables that already record each event — `login_events` (logins), `scan_records` (scans), `audit_logs`
where `action = 'report_exported'` (exports), `audit_logs` failure actions (errors), and the last
`db_size_log` row ≤ each day (storage). The page's numbers were previously generated in the browser
and never left it, so two admins could see different "last week" figures and nothing survived a
cleared profile.

**Rejected alternatives:**

- **A new rollup table + a background job writing it.** Duplicates data that is already dated and
  indexed in the source tables; five small aggregates over a ≤90-day window are cheaper than keeping
  a second copy correct. Add one only if the endpoint ever measures slow.
- **Reusing `/analytics/trends`.** That endpoint groups by **session** start date and counts scans per
  session; it answers "how did production go", not "what happened on the admin side", and its 30-day
  window is fixed.
- **Counting exports from `report_archive_record`.** The archive is opt-in per Report Output settings
  and deduped per entity, so it under-counts deliberate re-exports. `report_exported` audit rows are
  one-per-export by construction.
- **Daily bucketing in JS.** `audit_logs.created_at` is naive Postgres wall-clock while
  `login_events.created_at` is `timestamptz`; bucketing either with a JS `Date` reintroduces the UTC
  skew. Both are grouped with `created_at::date` in SQL, each in its own type.

**Corrected in the same change:** the "vs last week" comparison sliced the last 7 days out of the
already-period-filtered array, so the 7d view compared against an empty array and always showed 0%.
It now compares the last 7 full days to the prior 7 from the full 90-day series, shows "no prior
week" when there is no baseline, and colours a *rising* error count red.

**Known limits:** `activeUsers` is returned as `0` (no meaningful source); the lookback is capped at
90 days; exports is Reports-page exports only (BOM/session print endpoints audited under other action
names are not counted).

**Verified:** the exact SQL run against the dev DB returns 7 real rows (logins 1/2/3/2/2/1/4 over
2026-10-12…18, storage carried forward); `tsc --noEmit` clean on both packages; 15 test files / 166
tests pass; after rebuild + restart, `/api/admin/metrics/daily` answers 401 unauthenticated (routed
and guarded).


## [2026-10-19] Idle timeout actually ends the session

**Decision:** the per-device "Session timeout" setting now logs an idle user out. The server returns
it as `idleTimeoutSec` on `/auth/login`, `/auth/me` and `/auth/refresh` (and the admin equivalents);
the client watches real input and, once the window elapses, revokes the session and returns to login.

**Why:** the setting only shortened the access token. The client renewed that token automatically
(`auth-context.tsx`, 60 s before expiry), and every refresh minted a fresh 7-day refresh token, so an
open tab stayed logged in indefinitely — overnight, over a weekend. The label promised an end the
system never delivered. The admin-portal value had no effect at all: `/admin/auth/login` never read
it, and the admin token TTL is env-configured.

**Rejected alternatives:**

- **Server-only enforcement.** The server cannot see input; the refresh is on the client's schedule,
  so server-side "idle" would just re-measure the refresh interval. Any client-supplied activity
  header is spoofable. The security boundary that matters (revoking the refresh token) still happens
  server-side; the trigger is the client's.
- **Clearing only client state.** Leaves the 7-day refresh cookie valid in the browser — someone at
  the terminal could mint a new access token. The idle path therefore calls `/auth/logout` first.
- **`navigator.sendBeacon` for the logout.** It cannot set the `X-Requested-With` CSRF header, so the
  server rejects it. Used `fetch(..., { keepalive: true })` instead so the request survives the
  redirect.
- **Rewiring the admin token TTL to `session_timeout_admin_device_sec`.** That token has its own
  sliding/absolute TTLs (`JWT_ADMIN_*`); changing them is a separate auth-design decision. The idle
  logout enforces the configured value; if it is longer than the token TTL, the token wins.

**Related fix:** `POST /api/auth/logout` and `POST /api/admin/auth/logout` no longer require a valid
access token. The idle window equals the access TTL, so at expiry the access cookie is usually dead —
requiring it meant the refresh token was never revoked. Both routes only clear the caller's own
cookies and revoke the refresh token they already present.

**Known limits:** the trigger is client-side, so a deliberately hostile client can keep its own
session alive; the fingerprint binding and the admin force-logout path are the guards there. The idle
clock is not reset by background polling (notification/handover timers), only by real input. A changed
setting applies to existing sessions on their next `/auth/me` or login, not instantly.

**Verified:** `tsc --noEmit` clean on both packages; 22 frontend tests (new `idleElapsed` tests,
session-guard, AccessControl) and 45 auth/security/device-guard API tests pass; after rebuild +
restart `/auth/me` returns `idleTimeoutSec: 1800` on loopback, admin `/auth/me` returns `900`, and
both logout routes answer 200 with no session.

## [2026-10-19] Security backlog triage — one of three items actionable

**1. Verification hard 403 — NOT DONE, the soak says don't.**
The 2026-10-18 decision says harden after 48 quiet hours and not before. The warning log recorded
15 `VERIFICATION_ROLE_GATE_WARN` events, every one `role: storekeeper`, on all three routes
(`check-feeder`, `validate-mpn`, `save-scan`), between 2026-10-18 14:12 and 15:51 IST. The 48 h
window ends 2026-10-20 14:12. The log was not quiet: a storekeeper actively calls these endpoints,
so a 403 today would block them. Re-evaluate after the window and decide whether storekeeper joins
`VERIFICATION_SCAN_ROLES` rather than assuming it should be blocked.

**2. splice-stats soft-delete scoping — NOT DONE, unsafe as a read filter.**
Mapping `splice_records.changeover_id` to a session by either form (formatted
`SMT_YYYYMMDD_NNNNNN`, or bare numeric id) matches 27 of 38 rows; the other 11 are orphans whose
session rows no longer exist (ids 104, 103, 51, 38, 37). None of the matched rows currently belong
to a soft-deleted session, so the filter would change nothing today and would silently drop 11 real
splices. Canonicalise the write path (or backfill) first, as the route comment already says.

**3. Dependencies — Tier A landed (`b680e14`).**
Root `pnpm.overrides` floors raised to the patched versions: proxy-addr 2.0.7→2.0.8,
brace-expansion 1.1.18→1.1.21 / 2.1.4→2.1.7, ip-address 10.4.0→10.7.4, dompurify 3.4.13→3.4.17.
Overrides were chosen over parent upgrades because exceljs is already latest and still pulls the
vulnerable brace-expansion. Production audit: 15 findings → 2 (both high, both direct deps).
Tier B (landed): compression 1.8.1→1.8.2 and sharp 0.35.4→0.35.5 (native binding load-tested).
`pnpm audit --prod` now reports **no known vulnerabilities**.

## [2026-10-19] Licence is a signed file the running app cannot mint

**Decision.** The deployment licence is a single signed file, `/etc/smtverification/app.lic`
(override: `LICENCE_FILE`), verified server-side on every request before the admin router, the API
routers and the static SPA. The file is `base64url(payload).base64url(signature)`, signed with ECDSA
P-256/SHA-256 by a private key that lives only at `~/.smtverification/signing.key` on the vendor
machine. The app compiles in the public key (`artifacts/api-server/src/lib/licence/public-key.ts`).
The payload binds the client name, contact, issue/valid dates, a key reference and a device
fingerprint (hostname | platform-arch | lowest non-virtual MAC).

**Why.** Both previous mechanisms were bypassable from inside the running app:
`activation_enrollments` could be deleted (which returned the server to enrollment mode), and the
browser activation key lived in localStorage behind a patchable verifier. Admin could activate a key
from the portal. A file the app can verify but never sign removes all three. Deleting a DB row,
clearing localStorage or patching the bundle changes nothing.

**Also removed.** The browser activation/trial system (14-day local trial, activation screen,
blocking overlay, trial/expiry banners driven by localStorage) and its tests. The admin License page
is read-only: status, key reference, device ID, contact email. It cannot issue, extend or revoke.

**Exemptions.** `/api/health`, `/api/healthz`, `/api/licence/status`, `/api/licence/device-id`,
`/favicon.ico`, `/robots.txt`, and OPTIONS. Health is infrastructure and exposes no app data; the
licence endpoints are the renewal path; OPTIONS is CORS preflight. Everything else — admin
included — is blocked while the file is missing or invalid.

**Rejected.**
- *Next.js middleware plus an internal gate HTTP call.* Wrong stack: this is Express 5 + Vite/React,
  not Next.js. An in-process check is simpler and cannot be bypassed by calling a router directly.
- *Keeping the DB activation gate as a second layer.* Two sources of truth; deleting rows reintroduces
  the original bypass.
- *Admin activation as the recovery path.* The running app must not be able to grant itself access.
  Recovery is installing a new signed file and restarting.
- *A trial mode.* A trial the app mints is not a licence; the requested design has no trial.

**Limits.** The 60-second verdict cache means a replaced file can take up to a minute to apply (a
restart clears it). A hostname/NIC/OS change changes the fingerprint and requires re-issuing. Losing
the only copy of the `.lic` file blocks the app until a replacement is installed. Server-clock
rollback is not independently detected — dates compare against the server clock in UTC, so keep NTP
healthy. Back the private key up separately; losing it means a new public key and re-issuing every
customer.

**Verified.** `tsc --noEmit` clean on both packages; API 497 passed / 504 skipped (integration files
skip without `DATABASE_URL_TEST`), frontend 131 passed; both builds succeed. Live on the dev machine:
with the file moved aside, `/api/lines` and `/api/admin/auth/login` return 403 `licence_required`,
`/` returns 403 with the suspended page, while `/api/health` and `/api/licence/device-id` stay
reachable; with the issued 12-month dev licence restored, `/api/licence/status` reports 365 days,
`/api/lines` is 401 auth (not 403), `/` is 200 and `/api/admin/licence/status` is 401 auth.

## [2026-10-20] Licence gate remediation — rollback anchor, machine-id, permissions, locked health

**Decision.** Applied the remediation for the 2026-10-20 bypass audit (commits `2f37397` permissions,
`f78dde9` health, `968ab60` clock rollback, `82952be` machine-id):

- **Clock rollback (F1).** `verifyLicence()` now persists a monotonic high-water mark to
  `.last_verified` next to the licence (or `$LAST_SEEN_FILE`). A backward jump beyond 5 minutes
  returns `LICENCE_CLOCK_ROLLBACK`, and the error page renders “Clock Anomaly Detected”.
  - The anchor is written as `max(existing, now)`, never lowered. Writing the current time (as the
    first draft did) would let an attacker ratchet the clock back in 4-minute steps and stay valid;
    the monotonic value closes that.
  - The 60-second verdict cache is skipped when its timestamp is in the future. Otherwise a
    rolled-back clock would make the cache look permanently fresh and the anchor check would never
    run.
  - The anchor defaults next to the licence rather than a hardcoded `/etc` path so the same code
    works in the dev home and on the client; `LAST_SEEN_FILE` still overrides it.
  - First run with no anchor is allowed; the anchor is created after the first successful check.
    A local root can still delete the anchor or patch the process — this is defence in depth.
- **Machine-id (F2).** The fingerprint is now
  `hostname | platform-arch | lowest non-virtual MAC | /etc/machine-id`
  (`/var/lib/dbus/machine-id` fallback). This is a **breaking fingerprint change**: every existing
  `.lic` must be re-issued. The 12-month dev licence was re-issued for the new fingerprint
  (`de26d868…`, key id `20C425CF`, valid until 2027-10-19). The client’s licence must be re-issued
  in the same maintenance window as the deployment. A raw disk/VM clone may preserve
  `/etc/machine-id`, so this is an additional binding, not a clone-proof guarantee.
- **Permissions (F5).** Client install: `/etc/smtverification` is `750 root:smt-app`, `app.lic` is
  `440 root:smt-app`, and the anchor is `664 root:smt-app`. The service can read the licence and
  update the anchor but cannot replace either; other local users cannot read the licence. Updated
  `setup.sh` and the issuer’s printed next steps.
- **Locked health (F7).** While unlicensed, `/api/health` and `/api/healthz` return only
  `{ status: "locked", reason }`; DB pool/latency/cache stats are returned only when valid.
- **F8 (trailing slash) intentionally unchanged.** `/api/health/` stays blocked; monitoring must use
  `/api/health` or `/api/healthz`. Fail-closed is the correct default.
- **F3/F4/F6/F9/F10** remain as documented in the audit: operational/key-hygiene items or accepted
  tolerances; no code changes.

**Rejected.**
- *Lowering the anchor to the current time after a within-tolerance correction.* It creates a
  small-step ratchet that eventually walks the clock arbitrarily far back.
- *Relying on the 60-second cache during a rollback.* A negative cache age must force re-verification.
- *Exempting `/api/health/` speculatively.* The audit did not show monitoring using it; fail-closed
  wins until there is evidence otherwise.
- *Claiming machine-id is clone-proof.* A raw clone can preserve it; it is one more component, not a
  guarantee.

**Verified.** `tsc` clean; API 501 passed / 504 skipped; 11 verifier tests (4 new rollback cases);
white-box bypass audit 30/30 (case #30 now returns `LICENCE_CLOCK_ROLLBACK`); raw HTTP audit 48/48;
live: the new dev licence is valid, the old pre-machine-id licence returns `LICENCE_DEVICE_MISMATCH`,
a future anchor locks the app with `LICENCE_CLOCK_ROLLBACK` and a minimal health payload, and
removing the anchor restores a valid licence. DB backed up to
`backups/pre-audit-fix-20261020-0212.dump`.

## [2026-10-20] v2.9.0 deployed to the client — and the three deploy-time failures

**Deployed** v2.9.0 (tag `d25509b`) to `ucalelectronics98@192.168.10.114`, app
`/home/ucalelectronics98/smt-verification`, service `smt-verification`, port 4000. The app is live on
the signed licence; operator PCs only need a browser reload (there is no per-browser activation).

**Backup first (off-box).** App 48 MB + `pg_dump` 16 MB + `.env`/CREDENTIALS + schema/migrations/
service state, copied to `backups/client-pre-v2.9.0-20261020-034110/` (63 MB, `SHA256SUMS`
verified). The copy on the client is not the backup.

**Preflight licence.** New Device ID `5da2fe5b206cfebd4ff4c35befc903f758825e085d4675d999bb9dddaa99ba49`
(machine-id fingerprint); `.lic` issued for 6 months (key id `64DAE7DC`, valid until 2027-04-19),
verified with the new verifier against the client's Device ID and staged on the client before the
window.

**Failure 1 — a dev workspace package shipped without lockfile entries.** The first update stopped
at `corepack pnpm install --frozen-lockfile`: `artifacts/mockup-sandbox` added 58 dependencies that
were not in the lockfile's importers. The service had been stopped and the tree chowned, so the old
app hit `200/CHDIR`; recovery was `lock-app-dir.sh lock` + restart, which brought v2.8.0 back
healthy. Fix: prune `artifacts/mockup-sandbox` from the release; the updater removes stale copies
on the client.

**Failure 2 — the root-run licence validation created the log file as root.** The second attempt
installed, built, applied the 19 bootstraps + migrations, re-locked, computed and validated the
Device ID/licence, and installed the `.lic` (440 root:smt-app) + anchor (664). The service then
crash-looped: the updater's root-run `tsx` verification imports the logger, which created
`logs/app.log` as root:root; the service got `EACCES` and the `RotatingFileStream`'s unhandled
`error` event killed the process. Fix: the updater chowns the runtime dirs after validation, and
`logger.ts` now attaches a destination error listener so an unwritable log cannot crash the API.

**Failure 3 — `ProtectSystem=strict` blocked the anchor and the report archive.** The service
started and the licence was valid, but `/etc/smtverification/.last_verified` stayed empty and the
audit archive logged `EACCES`: the unit's `ReadWritePaths` listed only logs/exports/backups/`/srv`.
Fix: a systemd drop-in `10-licence-runtime.conf` with
`ReadWritePaths=-/etc/smtverification -$APP/artifacts/api-server/report-archive -$APP/report-archive`
+ `daemon-reload`/restart. The anchor now updates on every successful check; the archive has no
errors. `setup.sh` lists the same paths for fresh installs; `lock-app-dir.sh` carves out the report
archive dirs; the updater installs the drop-in.

**Verified live.** Service active; `/api/licence/status` valid, 182 days; `/api/health`
`status:ok`; SPA and admin portal 200; `/api/lines` 401 (auth); `/api/licence/device-id` returns
`5da2fe5b…`; `/api/admin/licence/status` 200 with key id `64DAE7DC`; anchor current; no
`EACCES`/archive errors; `CREDENTIALS.txt` now carries the signed-file procedure. The update's DB
dump is under `/var/backups/smtverification/`.

**Downtime.** The install/build plus the 90 s graceful stop on each restart. The app's shutdown
reaches the systemd `TimeoutStopSec` (90 s); a controlled restart can take that long.

**Repo follow-ups** (committed after the deploy, `6841370`): prune mockup-sandbox; report-archive
carve-out in `lock-app-dir.sh`; updater runtime chown + drop-in; `setup.sh` `ReadWritePaths`;
`logger.ts` destination error listener. The client already has the manual drop-in and permissions.

## [2026-10-21] Responsive layout for 15"/17"/32" screens

**Decision.** Cap the app content at 1536px and centre it; make the sidebar responsive
(`w-56 sm:w-60 lg:w-64 xl:w-72`, icon rail `md:w-14 lg:w-14 xl:w-16`); add xl/2xl columns to the
dashboard grids; convert the 50 hardcoded px font-size tokens in 19 files to rem equivalents (same
visual size at the 16px root); add Tailwind v4 `3xl`/`4xl` breakpoints; cap the admin shell content
at 1536px. Files: `components/layout.tsx`, `admin/components/AdminShell.tsx`,
`pages/dashboard.tsx`, `src/index.css`, plus the rem replacements. The viewport meta in
`index.html` was already correct. The admin portal keeps its 220px nav; only its content is capped.

**Why.** The 32" stretch was the absence of a content max-width, not the fonts. The 17" "zoom" is
OS/browser DPI: a 1600×900 panel at Windows 125% presents ~1280×720 CSS pixels, so the CSS viewport
shrinks and the responsive breakpoints/layout must adapt. The 256px sidebar was proportionally fine
but scaling it with the viewport matches the requested design.

**Rejected — the proposed root font-size clamp.**
`:root { font-size: clamp(14px, calc(0.875rem + 0.25vw), 17px) }`:
- It scales **every rem-based Tailwind spacing utility** (sidebar `w-64`, padding, gaps), not just
  text; the whole layout would grow with the root.
- It resolves to 17px at 1280px (the max), i.e. it makes the 17" at 125% DPI **larger**, the
  opposite of the goal. The spec's comment (15px at 1024 / 16px at 1440 / 16.5px at 1920) does not
  match its own formula.
- OS DPI scaling already scales CSS pixels; px vs rem does not counteract it.
The responsive layout at a 16px root is the fix; the px→rem replacement still makes the type
relative to the root.

**Verified.** Frontend typecheck clean; 131 tests pass; production build succeeds. Playwright at
1024/1280/1366/1440/1536/1920/2560 (temporary uppercase QA user, deleted afterwards):
- content cap 768 / 992 / 1078 / 1152 / 1248 / 1536 / 1536; sidebar 256 @1024, 288 from 1280;
- dashboard card grid 2→3→4 columns; report selector 3→4→5;
- `document.scrollWidth == innerWidth` and cap `scrollWidth == clientWidth` at every width;
- no console errors. Screenshots: `/tmp/smt-dashboard-*.png`, `/tmp/smt-reports-*.png`.

**Discovered and fixed separately.** `resolveLoginIdentifier()` uppercased any employee ID that was
not one of the six seeded names (`operator1`, `qa1`, …), so real IDs stored lowercase/mixed (the dev
DB has `suraj_gurav` and `Suraj_Gurav`) could not log in. The fix is the next entry.

**Not deployed** to the client. The client runs v2.9.0; this UI change needs a frontend build and a
release/update (the API serves the built SPA).

## [2026-10-21] Employee-ID login matches case-insensitively

**Decision.** The `/auth/login` user lookup now compares `lower(employee_id) = lower(input)`
(`lower(username)` on legacy schemas) and orders an exact-case match first:
`ORDER BY (employee_id = input) DESC`. The `resolveLoginIdentifier` helper — a hardcoded seeded-name
list with an uppercase fallback — is removed. Role, password, active and device checks are
unchanged.

**Why.** The old resolver uppercased every ID that was not one of the six seeded names, so real IDs
stored mixed-case (`Suraj_Gurav`) or lowercase (`suraj_gurav` — both exist in the dev DB) could
never be found. The seeded users and `EMP###` codes keep working, and a user can type their ID in
any case.

**Limits.** Case-variant duplicate rows are deterministic only when the typed spelling matches one
of them; the dev DB's two Suraj rows should be merged separately. `lower(...)` is not index-backed;
the login is rate-limited, so that is acceptable. The role still has to be selected correctly in the
form.

**Verified.** Live against the rebuilt dev API with a temporary mixed-case QA user:
`Mixed_Case_Login`, `mixed_case_login` and `MIXED_CASE_LOGIN` all returned 200 with the same
user/role; a wrong password returned 401. API typecheck clean; 501 tests pass. The temporary user
and its login/refresh rows were deleted (the append-only audit entries remain). Not deployed to the
client — v2.9.0 still runs the old resolver.

**Dev-licence note.** The dev Wi-Fi MAC changed between the responsive test and this check, so the
dev licence was re-issued for the current fingerprint (`dccb7750…`, key id `29FFDE8F`, valid until
2027-10-21); the previous `de26d868…` licence is kept as `app.lic.pre-wifi-mac.bak`. The client's
Ethernet fingerprint is unchanged.




## [2026-10-21] Analytics reports — filters that actually filter, one pass/fail vocabulary, charts for all twelve

The twelve report screens already existed end to end (`routes/reports.ts` →
`services/report-service.ts` → `pages/reports.tsx`). This pass fixed the parts that lied:

- **The line filter read `supervisor_name`** in FPY and Operator Performance. Picking a line
  filtered by who supervised it, not by `line_name`. Every generator now shares
  `sessionFilterSql`, and every query joins `sessions` so line / PCB / operator / shift apply to
  every report, not just the first few.
- **Custom date ranges were rejected.** The page sent `dateFilter=custom` *plus* start/end, and
  `validateFilters` refused the combination. Once through, a bare `YYYY-MM-DD` end date parsed as
  UTC midnight — dropping the last day's scans. "custom" is now the one dateFilter allowed to
  carry dates, and bare dates resolve to local start-of-day / end-of-day.
- **Each report had its own pass vocabulary.** FPY counted `manual_pass`; operator and feeder did
  not, and several denominators included NULL/unvalidated legacy scans. `PASS_RESULT_SQL` /
  `VALID_RESULT_SQL` / `FAIL_RESULT_SQL` are now the single definition.
- **Export ignored the selected filters.** The body sends `line` / `shift` / …, the generators
  read `lineId` / `shiftId` / …; `normalizeBodyFilters` maps them. The CSV header also carried a
  stray `}` after every column name.
- **Per-report filters added:** part number (feeder, component, lot, error analysis, deviations),
  lot number, alarm severity/type, error type, deviation status/approver, feeder-reliability
  minimum failures, and the trend metric. Dropdown values come from `GET
  /api/reports/filter-options` — distinct values from `sessions` / `scan_records`, not the master
  rosters — rendered as native `<datalist>` suggestions.
- **Charts for the five reports that had none:** alarm (stacked severity by day), feeder
  reliability, lot traceability, error type, deviations (donut). Trend is now one axis with a
  7-day trailing average instead of two y-scales. Daily OEE was *not* added to trend; the OEE
  report owns that formula.
- **Switching reports crashed the page.** The previous report's rows rendered against the new
  report's columns for one frame (OEE's `quality.toFixed` on an FPY row). Rows now clear
  synchronously on the click and a load-id guard drops a stale response.
- **Architecture kept as-is:** one reports page with a selector rather than twelve Wouter routes.
  The routes would duplicate the same shell and the selector already drives every report; the
  URL is not deep-linkable today, and nothing requested that.
- **Access unchanged:** `PAGE_ACCESS.reports` = supervisor/qa in the UI; the API also admits
  admin. This app has no `engineer` role — the supervisor account is the engineer role the spec
  names.

Verified: API typecheck + 504 tests (504 skipped), frontend typecheck + 131 tests, all twelve
endpoints 200 against the dev DB, filters narrow results, custom range returns rows, CSV export
applies the line filter with clean headers, and a Playwright pass over all twelve cards shows no
console errors.

## [2026-10-21] Review-fix pass — login ambiguity, licence MAC stability, report date bounds, archive publishing

Findings from the review, verified against the code before touching anything:

- **Ambiguous case-insensitive login now refuses.** `ORDER BY exact DESC` picked an arbitrary
  account when two rows differed only by case. The lookup reads at most two rows and
  `pickUniqueLoginCandidate` accepts an exact spelling, a single case-insensitive match, and
  nothing else — two variants with no exact spelling get the same generic 401 and count as a
  failed attempt. The functional index was **skipped**: `users` holds 17 rows on the dev DB, and
  an index is a schema migration, not a code fix.
- **Device fingerprint MACs come from sysfs.** `os.networkInterfaces()` only reports an interface
  while it has an address, so a down link or unplugged cable changed the licence binding. The
  fingerprint now reads `/sys/class/net/*` for interfaces with a backing `device`, accepts only
  `addr_assign_type = 0` (permanent — Wi-Fi randomisation is ignored), rejects invalid/all-zero
  MACs, and falls back to the interface list when sysfs has no usable address. The dev fingerprint
  is unchanged (`dccb7750…`); the updater still recomputes and validates the `.lic` before install,
  so a changed fingerprint fails loudly rather than half-deploying.
- **Report date strings are passed raw to `parseDateBound`.** `parseReportFilters` was constructing
  Dates first, which made `parseDateBound` return them unchanged — the custom end-of-day fix was
  dead code. Verified: a single-day alarm query for 2026-09-23 now returns the four 15:xx IST
  mismatches that the Date path dropped. `validateFilters` uses the same bound parser. Export now
  rejects missing/invalid date input with 400 instead of returning an empty file.
- **Audit archive publishes exclusively.** A unique per-run temp file, an atomic no-replace publish
  (`link`, exclusive-copy fallback), temp cleanup in `finally`, and coalesced overlapping
  `runAuditArchive` ticks. The day listing now stops one hour before the current day boundary, so a
  transaction that started before midnight and committed after it is still archived. Residual: a
  transaction open longer than an hour can land late; reconciling the CSV by row id is the upgrade.
- **Smaller fixes:** operator report `ORDER BY pass_rate DESC NULLS LAST`; expanded sidebar
  `md:w-64` (240 → 256px) so the operator header controls fit; report-specific filters reset and
  re-apply on report switch; alarm date-only values formatted from their components, not UTC
  midnight; the Flag column got its own React key (`id`) instead of duplicating `repeatFailures`;
  the updater uses an `mktemp` anchor passed via `ANCHOR` and cleans it from the exit trap.
- `flow.md` header moved to 2026-10-20, §10's activation narrative replaced with a pointer to
  §10g, and §10a now names `licenceGate` in the correct pipeline position.

Verified: API typecheck, 509 tests (504 skipped); frontend typecheck, 131 tests; both builds;
live custom-range/export/auth-lookup checks; Playwright at 768/1024/1280 confirms the sidebar
widths and no header overflow, and report switching drops the previous report's contextual fields
with no console errors.

## [2026-10-25] UCAL BOM import — RDEPL PART NO. is the internal P/N, the bare Part No. columns are vendor MPNs

The customer's file (`docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).csv`, and its
`.xlsx` twin) imported with the **KEMET vendor MPN stored as the internal part number** and the
customer's own `RDSCAP…` numbers dropped. The file was not at fault; the header mapping was:

- `HEADER_ALIASES.internalPartNumber` listed bare `Part No.` / `Part Number`. UCAL reuses those
  exact titles for the **vendor MPN** columns that follow each `Make/Supplier N`, so the first
  bare `Part No.` was bound as the internal P/N and `RDEPL PART NO.` was never read.
- `buildHeaderIndex` now binds `mpnN` positionally to the bare MPN header that immediately
  follows `makeN` (`BARE_MPN_HEADERS`), and a bare `Part No.` falls back to the internal P/N
  **only** when no make column claimed it. The generic aliases are gone from the internal-PN
  list; `RDEPL Part No` / `RDEPL Part Number` were added.

**VERIFIED on the real file:** `internalPN = "RDSCAP0353 \nRDSCAP0312 YAGEO"`,
`mpn1 = C0603C472K5RACAUTO`, `mpn2 = CC0603KRX7R9BB472`; identical for the `.xlsx`.
`docs/samples/BOM_IMPORT_EXAMPLE.csv` was corrected the same way.

**One mapping source.** The wizard used to map the CSV again in the browser, with its own copy of
the column rules — the duplicate is how the two paths could disagree. It now sends the raw text
(`{ csv }`) to `/api/bom/:id/import` and the server parses it; the step-3 preview stays
client-side for feedback only. `.xlsx` already went to the server as base64 and is unchanged.

`bom-reimport-preview.test.ts` had recorded the old mapping as a "KNOWN FINDING"; it now asserts
the correct one (`the CSV's RDEPL column is the internal P/N and each Part No. column its
vendor's MPN`) plus the fallback case (`a bare Part No. is the internal P/N only when no make
column claims it`).

Verified: 517 unit tests, 522 integration tests (36/36 files, scratch DB), typecheck clean,
renderer build 3.384 MB. The server bundle was rebuilt and the `smtverify-api.service` process was
restarted onto it (MainPID 101864, 17:46 IST, `/api/health` 200), so the mapping is live.
**BOMs already imported from this file need one re-import** to store the `RDSCAP…` values.
Working tree only — not committed.

## [2026-10-25] Shift handover → accept — verified end to end; recipient validation added

Exercised against a scratch DB with the built server (`127.0.0.1:3999`), real login cookies, CSRF
header and the same JSON bodies the UI sends — not mocked:

- A hands to B → **201**; B's pending list carries panel, shift output and notes.
- B before accepting → session **403**; accept with no supervisor/QA → **400**.
- B accepts → **200**; pending empties, session **200** and in B's list, `sessions.operator_name`
  becomes B. A keeps read access, `handoverGivenAway = accepted`, writes blocked
  (`handover_read_only`).
- Reject → **200**; B never gains access; A's `handoverGivenAway` is `null` again.
- The report payload carries `handovers`; the report UI table and the PDF builder both read it.

Finding 9 was re-checked and left alone: after A re-handed to C, B's pending row stayed live and
B could still accept. That is the recorded decision (first-accept-wins, no withdraw route), not a
regression.

**Gap found in this check, fixed the same day.** The picker lists active operators only, but
`POST /sessions/:sessionId/handover` did not validate `toOperatorId`. A crafted request was
accepted (**201**) for a **deactivated** operator and for a **QA user**; the deactivated account
cannot log in (**401**), and with no cancel route the giver stays read-only indefinitely. The route
now resolves the recipient's `role` / `is_active` and refuses anything but an active operator with
**400** (`The incoming operator must be an active operator account.`) before writing any row. Two
tests in `handover-accept.test.ts` — a deactivated operator and a supervisor passed as
`toOperatorId` — assert the 400; the inactive case also asserts no co-owner row was created. The
file passes **20 tests (1 gate skip, by design)** on a fresh scratch DB; api-server `tsc --noEmit`
clean; server bundle rebuilt. (The UI picker already filters both, so only a crafted request could
reach it.)

**Setup dependency, not a bug:** the accept dialog's supervisor/QA dropdowns read the `approvers`
master, not user roles. An empty roster disables "Continue changeover"; this dev DB has 2 + 2.

The handover verification itself changed no code; the recipient validation above was added after
it. Scratch DB dropped and the temporary server stopped.

## [2026-10-25] Six-hour auto-submit — verified live; a handover accepted near the boundary no longer gets submitted

**The rule, verified.** A changeover left `active` with no composed activity for **6 h** is
promoted by the background job (startup + every 10 min; `AUTO_SUBMIT_IDLE_MS`). Composed means
`GREATEST(start_time, max(scan_records.scanned_at), splicing_submitted_at)`, all compared in the
UTC wall-clock domain the columns are written in. Zero verified BOM feeders → terminal `incomplete`;
a partial load is forced to `pending_qa` even with the loading gate off; a complete load follows the
gate. Both paths ride `completeLoadingStage`, so they set `auto_submitted_at` /
`auto_submitted_missing_count`, queue the QA notification and write `SESSION_AUTO_SUBMITTED_STALE`.

Live evidence in the dev DB: **#1218** started 12:10:56 UTC and was auto-submitted at 18:12:52
(6 h 02 m, one poll late), 0 of 4 verified → `incomplete`, `missing=4`. **#1208** (13:53:30 →
14:26:23, 33 min) is the pre-fix timezone bug kept as history. No active session was past the
window when checked, and the running job had submitted nothing new.

**Gap found interaction with handover.** Accepting a handover writes `operator_name` only —
`sessions` has no `updated_at` — so the idle signal could not see it. A session started 7 h ago
whose handover B had *just accepted* was promoted to `pending_qa` on the next poll, i.e. minutes
after B took it over. The regression test was written first and failed pre-fix (`expected
'pending_qa' to be 'active'`).

**Fix:** `COALESCE((SELECT max(ho.accepted_at) FROM changeover_operators ho WHERE
ho.session_id = s.id), s.start_time)` is now one of the `GREATEST` terms. `accepted_at` is written
from a JS `Date` (UTC wall), so it is in the same clock domain as `scan_records.scanned_at`; the
column's `added_at` default (`now()`) is local wall and deliberately not used. Only acceptance
counts: a pending or re-armed handover does not hold the session open, so an unanswered handover
still ages out — noted as a `ponytail:` limit in the job.

**Verified:** `auto-submit-stale.test.ts` 9 passed / 1 gate skip (new handover test),
`auto-submit-marking.test.ts` 15/15, api-server `tsc --noEmit` clean, server bundle rebuilt with
the new subquery, `smtverify-api.service` restarted (MainPID 182973, 18:23 IST, `/api/health` 200),
auto-submitted row count still 2. Working tree only — not committed.

## [2026-10-25] Auto-submit idle window changed from 6h to 4h (user requirement)

**The rule is now 4h of continuous inactivity.** `AUTO_SUBMIT_IDLE_MS` is `4 * ONE_HOUR_MS`;
everything else about the selection is unchanged — the signal is still composed from
`start_time`, the latest `scan_records.scanned_at`, `splicing_submitted_at` and an accepted
handover's `accepted_at`. Any of those is activity and restarts the four hours. The window is
still computed in the UTC wall-clock domain (`now() AT TIME ZONE 'UTC'`), which is the domain the
timestamp-without-time-zone columns are written in. The audit/notification text is built from the
constant, so it now says "over 4h" without a second edit.

**Status mapping re-confirmed with the user.** A 4h-idle session always leaves `active`:

| State at the 4h mark | Status |
|---|---|
| 0 of N feeders verified | `incomplete` — terminal, `end_time` set, BOM frozen, out of the QA queue |
| Some verified, some missing | `pending_qa` — QA reviews it; `auto_submitted_missing_count` is frozen and the badge says incomplete |
| All verified | `pending_qa`, or `qa_confirmed` when the loading QA gate is off (the job inherits the gate) |

The partial case deliberately stays `pending_qa`, not `incomplete`: marking it incomplete would
drop it out of QA with the missing feeders unreviewed. The user chose this mapping explicitly.

Tests updated for the new threshold: 3h idle stays active, 4.5h is just past, and the 31-minute
UTC/local regression test now reads "not four hours". `auto-submit-stale.test.ts` passes 9 (1 gate
skip); `auto-submit-marking.test.ts` passes 15/15. The marking hook tripped the known 60s
cold-import timeout on two runs and passed unchanged with a 180s hook timeout, so that is the
documented flake, not a regression. api-server `tsc --noEmit` clean. No session was in the 4–6h
band when the window changed, so the restart submitted nothing. Server bundle rebuilt; service
restarted onto it (health 200). Working tree only — not committed.

## [2026-10-26] Notification bell — redesigned and relocated from the sidebar to the top bar

**What was wrong.** The bell lived in the narrow sidebar logo row (next to theme/minimise). Its
320px dropdown opened leftward over the nav column, so notifications visually sat ON TOP of the
menu; the badge counted only the rows the panel fetched (`?limit=30`), so "30" was the cap, not the
unread total; rows were indistinguishable flat lines — a bare dot for type, no unread state visible
once marked, no empty-state.

**Relocation.** The bell moved into the existing AppShell top bar (`components/AppShell.tsx`),
right of the changeover-ID badge, so the dropdown hangs under the top bar over page content on both
breakpoints. The sidebar header and the mobile-only Layout header lost their bell (their theme and
minimise controls are untouched), and the panel now always opens right-aligned. Floor mode still
hides the whole shell including the bell; the admin/store portals never rendered the bell and still
don't.

**Redesign (`components/NotificationBell.tsx`).** Rows carry a tinted type chip (success/error/
warning/info icon; unknown types fall back to a neutral info chip), unread rows get a subtle
primary background plus a dot and bold message, seen rows are muted, detail is 3-line clamped, and
timestamps expose the absolute time on hover. The panel header shows an "N unread" chip. The feed
is fetched with `?limit=100` (the route's clamp) and the badge is honest to that cap: `99+` only
past 100 real unread rows, instead of stopping at the old 30. Auto-clear-on-view and the 15s poll
are unchanged, as is the server CTT contract (GET /api/notifications, POST .../seen); no API or
schema change was needed.

Verified in the running app with a temporary supervisor login via Playwright at 1280×800 and
390×844: bell top-right in both, panel opens right-aligned and fits the mobile viewport, unread
tint + dot render, badge now reads the real unread total (70 vs the old capped 30). The temporary
user and its login/seen rows were deleted after the check. Frontend typecheck clean, renderer build
3.39 MB (JS budget 4 MB), 132/132 tests pass. Working tree only — not committed.

## [2026-10-26] Notification panel — "Clear all" button (device-scoped dismissal)

**What was added.** A "Clear all" button in the bell panel header (`components/NotificationBell.tsx`),
next to the unread chip, with an eraser icon and a tooltip stating what it actually does. Disabled
while the mark-seen mutation is in flight; hidden entirely when the panel has no visible rows.

**Semantics (deliberate).** Clearing hides the loaded rows **on this device only** — it is a client
filter, not a server deletion. The button (a) marks any visible unread rows seen on the server
(`POST /api/notifications/seen`, same as auto-clear-on-view, so the badge empties on every device)
and (b) records the dismissed ids in localStorage
(`notifications_cleared_ids`, capped at the newest 500). Rows already seen stay visible in the panel
until cleared; rows that arrive **after** a clear still show up normally on this device. Dismissed
ids are pruned to ids still present in the fetched feed, so the list never outlives the 100-row
window. Server history is never deleted — no API or schema change. Alternative rejected: a
server-side "cleared-before" watermark on the user would have hidden history across devices and
needed a migration for zero UX gain.

Verified live with a temporary supervisor login via Playwright (1280×800): panel opened with the
button in the header, one click emptied the panel to the empty state and dropped the badge
(`99+` → none), the dismissal survived a full page reload (100 ids persisted, panel still empty on
reopen), and the Clear button correctly disappears from the header when no rows are visible. The
temporary user (and its login_events/notification_seen rows) was deleted afterwards. New test file
`components/__tests__/NotificationBell.test.tsx` — 4 tests: badge counts only unread, clear empties +
stamps the unread ids server-side, clear survives a remount, post-clear rows show. Full frontend
suite 136/136, `tsc --noEmit` clean, renderer rebuilt (bundle under the 4 MB budget). Working tree
only — not committed.

## [2026-10-26] Dashboard "Active Sessions" — sessions in the splicing phase were invisible

**Reported.** The dashboard's Active Sessions section (cards + KPI + "View all" count) only listed
sessions with status literally `active` (feeder-scanning phase). A session that finished feeder
scanning and moved into the splicing phase — the flow flips it `active → active_splicing`
(`sessions.ts` start-splice endpoint), then through `splicing_pending_qa`/`pending_qa`/
`qa_in_review`/`qa_confirmed` — vanished from "Currently running verification sessions", although
the server's own single-active guard treats `active_splicing` as an in-progress session and the
`/feeder/sessions/active` board it links to shows every non-terminal status.

**Fix (frontend only, no API/schema change).** New tiny helper
`src/lib/session-status.ts`: `TERMINAL_SESSION_STATUSES = completed | cancelled | incomplete`
(mirrors `api-server/src/lib/bomSnapshot.ts`) + `isSessionInFlight()`. `pages/dashboard.tsx` now
filters with it, and each card's hardcoded green "active" chip was replaced by the shared
`StatusBadge` (exported from `ActiveSessions.tsx`), so a splicing-phase card is labelled "splicing",
pending-QA "pending qa", etc., using the same labels/colours as the Active Sessions board — the
section's source of truth. Both dashboard variants (operator and supervisor sections) were updated;
the `useListSessions` feed already returns all statuses, so nothing else needed to change.

Deliberately NOT touched: `my-sessions.tsx` has its own buckets (it counts `qa_confirmed` as
"done") whose semantics disagree with the board — one thing at a time; AppShell's
`isRunningSession` is a cosmetic header pill only.

Verified live: test session 1219 was flipped `active → active_splicing` directly in the DB
(reverted afterwards — two UPDATE statements, no scans touched): the dashboard KPI counted it and
the card rendered with a "splicing" chip and working Resume link. Temporary supervisor user used
for the check was deleted afterwards. New unit test `lib/__tests__/session-status.test.ts` (every
non-terminal status counts as in-flight, terminal ones don't); full frontend suite 138/138,
`tsc` clean, renderer rebuilt. Working tree only — not committed.

## [2026-10-26] Operator auto-logout vs admin dashboard — verified end to end (no code change needed)

**Request.** Confirm the operator auto-logout (idle timeout) is changeable from the admin dashboard.

**Architecture as found.** The admin portal's Access Control page holds three session-timeout
fields ("end device", "store device", "admin device", seconds). Save calls
`PATCH /api/admin/security-settings` — validated server-side to 60 s–24 h, upserted into the
single `security_settings` row, cache invalidated, audit-logged. Every operator/QA/supervisor login,
token refresh, and `/auth/me` response carries `idleTimeoutSec = sessionTimeout<DeviceType>Sec`
resolved from the *requesting device's* registered `device_type` (deviceGuard match by IP); the
client (`useIdleTimeout`) auto-logs-out after that window with no pointer/key/wheel/touch/scroll
input — checked every 15 s and immediately on tab re-becoming visible — and revokes the refresh
token server-side (`/auth/logout` with keepalive) before redirecting to the login page.

**Live proof.** Registered a temporary `end_device` (TEMP-idle-test → 192.168.122.1, this host's
virtual NIC) so the browser presented exactly like a shop-floor tablet. Logged into the admin
portal API and set the end-device timeout 1800 → 60, logged in as a temp operator over that device:
`/api/auth/me` returned `idleTimeoutSec: 60`. After 80 s of zero input the app redirected to
/login, further calls confirmed 401 (session genuinely revoked server-side). Restored the row
(end-device back to 1800, maintenance mode back to true—the found state), logged the admin out,
deleted the temporary device row, temp operator and temp admin and all of their login_events.
Everything under working tree/DB now matches the pre-check state.

**Nuances worth knowing (documented, not fixed).**
1. The setting is per device *type*: real tablets registered as `end_device` get the end-device
   window; sessions from the server host itself (loopback → `server`, e.g. this dev machine)
   fall back to the global access-token TTL — so testing on localhost always shows the
   global value, not the admin-set one.
2. `security_settings.maintenanceMode` is currently **true** in this DB (set 2026-10-19): all
   non-admin devices get `503 maintenance_mode`. It didn't show up earlier because localhost is
   excluded from the device check entirely. If tablets are expected to work, maintenance mode
   must be turned off in the admin portal.
3. An already-logged-in device adopts the new window at its next proactive token refresh —
   no re-login required. The operator app's own tests run unchanged; no frontend/backend code
   was touched in this check.

## [2026-10-27] Auto-logout on the server host — main-app sessions now follow the admin setting

**Reported ("but still I can access").** After verifying end-device auto-logout yesterday, the
window was still NOT the admin-set value on the server's own browser: deviceGuard classifies
loopback and this host's LAN IP (192.168.3.189, registered as a `server` device) as deviceType
`server`, and `sessionTtlForDevice` deliberately returned `undefined` for it →
`idleTimeoutSec` fell back to the global access-token TTL — invisible to and not changeable from
the admin dashboard. So an operator/supervisor working on the host itself (e.g. during
commissioning, or the office PC that is literally the server) sat outside the admin-settable
window.

**Fix (server, one function).** `routes/auth.ts sessionTtlForDevice` now resolves the end-device
window for `server`/bootstrap-undefined devices too (store_device/admin_device mappings unchanged).
The belt-and-braces `?? getAccessTtlSec()` fallback lines remain but are now unreachable while a
security_settings row exists (it seeds itself on fresh installs). The admin portal is untouched —
`admin.ts` already returned `sessionTimeoutAdminDeviceSec` for its own logins regardless of device
type, so admin-portal idle behaviour is unchanged by this edit.

**Verified live (host path).** Rebuilt bundle, restarted the systemd service (new MainPID,
healthz 200). Temp admin set end-device timeout to 60; a temp operator logged in from
**localhost** (the previously-ignoring path) got `idleTimeoutSec: 60` in `/auth/me`; after 80 s of
zero input the app redirected to /login and follow-up `/auth/me` returned 401 — the session was
revoked server-side. Settings restored (end-device 1800 as found, maintenanceMode left at the
found state), temp admin/operator and their login_events deleted.

**Tests.** New case in `__tests__/security-hardening.test.ts`: a bootstrap (server) login must
report the settings-driven window — asserted with 777 (distinguishable from the 1800 default);
the mock must swap the settings ROW for the request duration because login reads it twice
(threshold + TTL). Full api-server unit suite: 518 passed / 21 skipped files
(59 files); one earlier full-suite exit-1 on this loaded machine did NOT reproduce on re-run —
same flake class as the 60 s-hookTimeout note in AGENTS.

## 2026-10-27 — Audit-chain "break at #463" investigated: 4 anomalous rows, no tampering; verifier now walks the entire chain

**Reported.** Admin Integrity page: *"Chain break detected — 2,322 audit rows verified — First break at row #463 (8/30/2026, 10:40:58 PM)"*.

**Investigated row-by-row (local recompute of all 2,324 rows with the current AUDIT_HMAC_SECRET, under both wall-clock readings).** The table splits into 748 legacy rows with `chain_hash IS NULL` (pre-Module-10 writers — the verifier skips them by design) and 1,576 chained rows, of which **1,572 verify with the current secret**. Exactly **four** chained rows fail, in two independent classes:

1. **#463, #464 (8/30/2026 ~22:40 IST, two `UNAUTHORIZED_ACCESS` denials on session `SMT_L3_1788109854543`, 36 ms apart)** — their stored hashes reproduce under *no* candidate: neither the current root `.env` secret nor the artifact-local `artifacts/api-server/.env` (mtime Aug 24) secret; not for any of the 1,576 stored prev-hashes or the genesis `""`; not for IST/UTC/offset/embedded-timestamp ISO variants; not with `changedBy`/`entityId` alternates. The two rows were signed with a key/content state that no longer exists anywhere on disk. Timing and shape fit **a concurrent second writer** (dev run vs systemd service, different env snapshot) during the Module-10 deploy window on Aug 30. Every row before and after them chains correctly — **not tampering**, and the chain continues through their stored bytes, so they anchor, not suspend, the rest of the chain.
2. **#470 (8/30) and #2109 (10/22) — stale chain-head rows, benign and EXPLAINED.** Both rows' hashes equal HMAC(current secret, prev = an *earlier* row's stored hash — #462 and #2106 respectively): a writer instance whose in-memory `chainPromise` head predated newer rows (idle process between boots / second instance) then wrote exactly one row. № 2109's TRUE authorship is provable: it re-verifies perfectly against its real prev #2106 under the current secret. `created_at` wall clock is non-monotonic across ids in that window for the same reason (out-of-order writers).

Also debunked along the way: the `.env` mtime is Oct 19 but `AUDIT_HMAC_SECRET` itself was **not** changed then (rows spanning Oct 19–26 verify with the current value); no triggers/UPDATE paths touch `audit_logs`; `canonicalize()` is byte-identical since the chain was introduced (git 80fa165 → HEAD).

**Real defect found and fixed (server + admin UI).** `verifyAuditChain()` aborted at the FIRST mismatch — so the old page's "2,322 audit rows verified" was misleading (it had stopped verifying at row 463) and any later anomaly (like #2109) was invisible. Rewritten as a **full walk** that chains from each chained row's *stored* hash, returning `{total, chained, okCount, brokenAt (kept for compat), mismatches[]}`; `/api/admin/audit/integrity` passes it through verbatim. The Integrity page now lists **every** mismatching row with id/action/timestamp, shows honest counts ("1,575 of 1,579 chained rows verified · 748 legacy rows skipped"), and the copy explains the rotated-secret/stale-head possibilities without asserting tampering. Overview tile unchanged (still keys off `brokenAt`).

**Tests.** New `__tests__/audit-chain-verify.test.ts` (3 cases: all-verify counts; edited-row-attributed-but-walk-continues; legacy-NULL skips + stale-head attribution) — fixtures craft real HMACs, and one case regresses the exact canonical key order. New IntegrityCheck page test (4 cases: mismatch list + counts, intact state, legacy payload fallback, unreachable endpoint). Full suites: api-server 521 passed / 60 files (+3), frontend 142/142 (+4), typecheck clean.

**Deployed + verified live.** Bundle rebuilt, service restarted (new MainPID, healthz 200). Live `/api/admin/audit/integrity` reports `okCount 1573/1577, mismatches [463, 464, 470, 2109]` and the new Integrity page renders the four-row list with correct counts (verified via temp admin UI login; temp user + login_events deleted — their chained audit rows stay, as any deleted user's historic events do).

**Consciously NOT done:** no re-anchoring / rehashing of the four rows (a tool that re-signs the tamper-evidence chain was deliberately pruned before — decision 2202-area). #463/#464's signing key is unknowable from stored data; if the true margin ever matters (formal audit), the acceptable answer is documented re-anchoring with client sign-off, not silent rehash.

## 2026-10-27 — BOM duplication option (BOM Manager list) [VERIFIED]
- User ask: duplicate a BOM in the BOM section so the copy can be edited independently.
- Observation: `POST /api/boms/:id/revisions` (bom-comprehensive.ts) already creates an independent copy (new row in the `parentBomId`/`isLatest` lineage, active items copied verbatim, unique revision label within lineage). The detail page's "New Revision" button exposes it — but only there; the BOM Manager list had no duplicate action.
- Change (frontend only, zero server changes):
  - `BomCard.tsx`: new optional `onDuplicate` prop + "Duplicate revision" menu item (Copy icon, after Re-import).
  - `bom-manager.tsx`: duplicate dialog state/handlers, `POST /api/boms/:id/revisions` with `sourceBomId` = the card's BOM (copies THAT revision's items), label+notes fields (`#duplicate-revision-label`, `#duplicate-revision-notes`), empty-label blocked client-side; success → toast, refetch, navigate to `/bom/{newId}?mode=edit` so the user lands in the editable copy. Requires supervisor (existing `PAGE_ACCESS.bomManager` gate, unchanged).
- Tests: `bom-manager-duplicate.test.tsx` (+2): dialog opens via Radix pointerDown, POST payload asserted (`revisionLabel`, `sourceBomId: 17`), navigation `/bom/99?mode=edit`; empty label sends no request. Note: `fetchMock.mockClear()` between tests (call-history bleed).
- Gates: typecheck clean; FE suite 144/144; renderer rebuilt. No server edits.
- Live verification (temp supervisor TEMP-SUP-*, deleted after): `/bom` card menu shows "Duplicate revision"; dialog opens with label/notes/Cancel; Cancelled WITHOUT submitting — a real submit flips `isLatest` across the lineage and would create a BOM copy in the live DB, so only the pre-flight path was exercised live (POST path covered by unit tests with mocked fetch). Detail page `/bom/3` shows "New Revision" in view mode (it was already outside the edit-mode gate).
- Endpoint choice note: the revisions endpoint has no `requireStepUp` (unlike bom.ts write routes); reusing it as-is keeps duplication friction-free and its existing lineage/label validation intact.

## 2026-10-27 — BOM duplication REWORKED to standalone BOM [VERIFIED]
- User correction: duplication must create a totally SEPARATE BOM, not a revision of the source. The previous round reused `POST /boms/:id/revisions`, which puts the copy inside the source's `parent_bom_id` lineage — wrong semantics.
- Server (small addition, `bom-comprehensive.ts`): `POST /boms/:id/duplicate` — loads the source, inserts a standalone root (`parentBomId: null`, `isLatest: true`, `revisionLabel/Notes: null`, `revisionNumber: 1`, `status: 'active'` even when the source is locked/held; header fields version/product/customer/cavityCount/lineId/machineId copied), copies active items verbatim, `auditLog BOM_DUPLICATED` (added to the audit event union), `invalidateBomCache()`. Name defaults to `"<source> (Copy)"` when body.name is empty; description falls back to the source's. No step-up required (creates data; touches nothing existing). 404 unknown BOM, 400 non-numeric id.
- Frontend (`bom-manager.tsx`, `BomCard.tsx`): menu item renamed "Duplicate BOM"; dialog now has **New BOM name** (prefilled `<name> (Copy)`) + Description (prefilled from source) instead of revision label/notes; POSTs to `/api/boms/:id/duplicate`; navigates to the new copy in edit mode. Detail page's "New Revision" button untouched (genuinely a revision).
- Audit union: `BOM_DUPLICATED` string added (`auditLogger.ts`); served live shows `action=BOM_DUPLICATED, detail=BOM #2 "IMCR" duplicated as standalone BOM #46 ...`.
- Tests: new backend `bom-duplicate.test.ts` (3: root-fields copied+items&_oldId stripped+no update+audit BOM_DUPLICATED; 404; 400) — backend 524 passed / 60→? files (suite count rose with the new file); FE `bom-manager-duplicate.test.tsx` rewritten (2: POST `/duplicate` payload has NO `sourceBomId`, navigation, prefill; empty name sends nothing) — 144/144; typecheck clean; server + renderer rebuilt, service restarted (new PID).
- Live E2E (temp supervisor, deleted after): created a real duplicate ("Z_TEMP-DUP-COPY" of IMCR #2) — landed `/bom/46?mode=edit`; DB row verified `parent_bom_id NULL, is_latest t, revision_label NULL, revision_number 1, status active`, 1 item copied matching source; then hard-deleted the copy+items (rows only — the `BOM_DUPLICATED` audit row stays, consistent with the append-only chain precedent).

## 2026-10-27 — Duplicate dialog now carries the FULL BOM edit field set [VERIFIED]
- User ask: the duplicate dialog must expose every field the BOM edit/import form has — BOM Name*, Version*, Product, Customer, Cavity Count*, Line Number ("— not assigned —"), Machine ("Pick a line first"), Description.
- Server (`bom-comprehensive.ts` duplicate route): accepts overrides for version/product/customer/cavityCount/lineId/machineId; any blank/absent field falls back to the source's value (straight "duplicate as-is" still works via the same endpoint). cavityCount must be integer >= 1 → 400 otherwise. Line/machine pairing reuses `validateLineMachine` — now **exported** from bom.ts (single source of truth shared with POST /bom and POST /sessions) — machine not on the chosen line's roster → 409 exactly like create; tags overridden only when the caller actually sent one, otherwise source tags carry over.
- Frontend (`bom-manager.tsx`): dialog rebuilt to the import wizard's field conventions (same placeholders "e.g., v1.0", "Product name (optional)", "— not assigned —", "Pick a line first"; changing the line clears the machine). Line roster fetched once from `/api/lines` when the dialog first opens. Dialog validates name/version/cavity client-side; payload always includes lineId/machineId ("" = unassigned).
- Tests: backend `bom-duplicate.test.ts` extended to 6 (header overrides + source-tag passthrough; cavity 0→400 with no write; valid pairing via shared helper 201; machine on another line 409; plus the original root/404/400 tests). Backend suite 527 passed. FE `bom-manager-duplicate.test.tsx`: full-field prefill + payload asserts (name/version/product/customer/cavityCount/lineId/machineId/description, no sourceBomId), empty-name still sends nothing — 144/144. Typecheck clean.
- Live E2E (temp supervisor, deleted after): duplicated IMCR with all fields overridden (Z_TEMP-FULLCOPY, v9.9, Prod X, Cust Y, cavity 4, Line - 01 + YSM-20R) — landed `/bom/48?mode=edit`; row verified with every overridden value + `parent_bom_id NULL, is_latest t, revision_label NULL, revision_number 1, status active`; copy+items hard-deleted after (audit row stays, chain precedent). Server rebuilt, service restarted (PID 510459; `systemctl start` still logs a dbus "Connection timed out" but the start succeeds — same quirk as the earlier rounds).

## 2026-10-27 — Session wrap-up: all work complete, debris cleared [VERIFIED]
- Delivered this session (all live-verified, all logged above): notification bell Clear all; dashboard Active Sessions in-flight filter; operator auto-logout server-host fix (sessionTtlForDevice); audit chain investigation (4 anomalous rows classified, honest full-walk verifier report); BOM duplication as a STANDALONE BOM via new POST /boms/:id/duplicate (own lineage root, items copied, BOM_DUPLICATED audit event) with the full import-wizard field set in the list dialog (name/version/product/customer/cavity/line/machine/description, wizard conventions, shared validateLineMachine pairing rule).
- Gates at close: typecheck clean; backend 527 passed / 1047 total; frontend 144/144; server + renderer bundles rebuilt and running (PID 510459, healthz 200); endpoint smoke SMOKE_OK (255 routes, no 5xx).
- Cleanup state: zero temp users, zero login_events for temp users, zero test BOM copies (audit rows intentionally stay — append-only chain); /tmp/opencode empty; .playwright-mcp emptied (140+ stale console/snapshot/screenshot files from Oct 22–23 rounds removed); repo root has no stray screenshots.

## 2026-10-27 — BOM detail page: Sr-No ordering + full content visibility [VERIFIED]
- User report on /bom/47?mode=view (their duplicate "Sampl (Copy)", 10 items): content areas incomplete and component rows not ordered by Sr No.
- Investigation: data and endpoints were always returning full rows; rendering verified fine at :5173 and :3000. Real issues found: (1) GET /api/bom-items returns rows in insertion order — displayed as 1,13,14,2 … instead of Sr-No order (sr_no is free text; lexicographic DB sort would be wrong anyway); (2) DESC and Remarks cells were `max-w-xs truncate` — long values silently clipped; (3) view-mode header chips showed only Version/Product/Customer — Cavity/Line/Machine were invisible though the fields exist.
- Fixes (bom-detail-v2.tsx, frontend only): filteredItems now sorts numeric-aware by Sr No (parseFloat; non-numeric falls in after numbered ones, then feeder #, stable) in BOTH view and edit modes; DESC/Remarks cells now `whitespace-normal break-words` (no clipping); header chip row extended with Cavity Count, Line (name resolved via /api/lines), Machine (roster-resolved) chips.
- Note: BOM 47's Sr No values include TWO rows with Sr No "2" (user's own data; import doesn't dedupe) — sort keeps them adjacent.
- Gates: typecheck clean; FE 144/144; production bundle rebuilt (dist 03:58) + Vite dev serves the fix immediately. Verified live at :5173/bom/47?mode=view: chips Version/Product/Customer/Cavity/Line/Machine all present, Sr cells 1,2,2,3,13,14,15,16,17,18, DESC unclipped. Temp supervisor deleted after verification; screenshots/console logs removed.

## 2026-10-27 — CSV import: auto-assign Sr No when the file has none [VERIFIED]
- User ask: import a CSV without an Sr No column and get sequential Sr Nos automatically.
- Findings: the wizard (POST /bom/:id/import via assignSrNo) and re-import dialog already auto-assign and support opt-in renumber; POST /bom-items (manual add) already assigns max+1. The ONLY hole was the BOM detail page's own edit-mode "Import CSV" (bom-detail-v2 handleFileUpload): it hardcoded `srNo: undefined` for every row AND never read an Sr column even when the file had one — Sr values in such CSVs were silently discarded and the server re-sequenced.
- Fix (bom-detail-v2.tsx): add srNo column aliases ("srno", "sr no", "sr", "s/no", "sl", "slno", "serial no", "serial" — normalised lowercase-alphanumeric; "#" deliberately omitted because normalising yields an empty string which `includes("")` would match ANY header); pass the CSV's Sr value when present, undefined when the column is absent/blank — the server then assigns the next sequence number (max numeric + 1), so a Sr-less CSV numbers 1..N in file order.
- Also verified during the fixing round: the /bom/:id route ignores `?mode=` on reload (bom 49 landed in view mode; the Edit toggle clicked to reach edit). Left as-is (mode param from in-app navigation works — out of scope).
- Live E2E (temp supervisor, throwaway BOM, deleted after): CSV with NO Sr column → rows got Sr 1, 2, 3 in file order; CSV WITH Sr column (11, 12) → values respected; table sorted 1,2,3,11,12 by the existing Sr ordering. Typecheck clean, FE 144/144, production bundle rebuilt.

## 2026-10-27 — Session close (post Sr-No round) [VERIFIED]
- All work complete and verified: API healthy at :3000 (200), dev UI serving; backend 527 tests, frontend 144/144, typecheck clean; smoke clean.
- Cleanup: zero temp users, zero test BOMs, no stray screenshots/tmp/.playwright-mcp files.
- Everything uncommitted in the working tree per user instruction; commit only on request.

## 2026-10-27 — BOM table: all component columns visible, Values everywhere, bulk edit [VERIFIED]
- User ask: every component field (SR NO, Feeder, UCAL Internal PN, Required Qty, Ref Location, Description, Values, Package, Make 1–8, MPN 1–8, Remarks) visible as table columns in the BOM section, present in the component edit window, plus a bulk edit option.
- Table (bom-detail-v2): collapsed "Make 1 / MPN" + "Alternates (MPN 2-8)" columns replaced by 26 individual columns (incl. new Values; PKG now canonical packageDescription first, UCAL canonical internalPartNumber first). Empty-state colSpan 11/13 → 26/27 (edit). Horizontal scroll + sticky SR/Feeder kept.
- Values plumbing: edit dialog gained an edit-values field; Add dialog/state/payload gained values; detail CSV import reads a Values column (aliases "values"/"value", normalizeHeader-stripped); server PATCH /bom-items/:id + POST /bom-items now accept and store `values` (schema column existed all along; wizard import path already mapped it via buildHeaderIndex).
- Bulk edit: "Edit Selected" button in the selection bar next to Delete Selected; dialog lists all 23 text/number fields ("blank = unchanged"); apply PATCHes each selected id in parallel (same allSettled pattern as bulk delete), skips missing keys (PATCH treats undefined as "don't touch"), mixed success/failure toasts, selection cleared, data refetched; dialog pauses the 12 s polling like other dialogs.
- Live E2E (temp supervisor + throwaway BOM Z_TEMP-BULKEDIT, deleted after): CSV with the full 14-column header imported into all 24 columns incl. Values; edit dialog shows Values prefilled ("10k Ohm"); bulk edit over 3 selected items set Make 1 → "BULKMAKE", Values → "BV9" (DB-verified) while blank fields stayed unchanged; dialog closes and selection clears.
- Gates: typecheck clean (fe + api), FE 144/144, backend 527 passed (520 integration skips as usual), server+renderer bundles rebuilt, API healthz 200 after restart. Cleanup: 0 temp users / test BOMs / files / screenshots.

## [2026-10-27] v2.10.0 deployed to the client via SSH — clean window

**Deployed** tag v2.10.0 (commit `29b966f`) to `ucalelectronics98@192.168.10.114`, app
`/home/ucalelectronics98/smt-verification`, service `smt-verification`, port 4000.

**Ships (user-requested features since v2.9.0 + the reports overhaul):** BOM standalone duplicate
(`POST /boms/:id/duplicate` + dialog), BOM Sr-No ordering, CSV Sr auto-assign on the detail-page
import, all 24 component columns visible in the BOM table, Values field everywhere (edit dialog,
add dialog, detail CSV import, PATCH/POST), bulk edit of selected items ("Edit Selected",
blank = unchanged), audit-chain Integrity full-walk verifier + admin IntegrityCheck page,
notification Clear all, dashboard Active Sessions filter, operator auto-logout host fix, report
archive destinations (mirror + retry loop + DB backup schedule), mixed-case login refusal,
licence fingerprint from sysfs, reports v2 filters/vocabulary/charts/PDF rebuild.

**Pre-flight:** `pnpm verify` exit 0 (throwaway DB: typecheck → api-server unit → 36 integration
files (no silent skips) → frontend 144/144). Off-box backup taken BEFORE the window:
`backups/client-pre-v2.10.0-20261027-054617/` (app tar excluding node_modules/.env/CREDENTIALS +
pg_dump 17.3 MB + migrations/schema/service/drop-in state, SHA256SUMS verified ~70 MB) —
mirrors the v2.9.0 recipe. package-release v2.10.0 (1.4 MB, secret-scan clean) → scp tarball +
sha256 + updater to the client home.

**New server-side migration this release:** `lib/db/src/add-report-archive-destinations.ts`
(report_archive_record per-destination/mirror/hash columns + retry index) — idempotent ALTERs;
the v2.10.0 updater's bootstrap loop gained it (v2.9.0's list lacked it). Licence NOT re-issued:
the existing client-side `ucal-v2.9.0.lic` (Device ID `5da2fe5b…`, key id `64DAE7DC`) is valid
until 2027-04-19; the updater defaults to it and re-validated with the new code, fingerprint
unchanged.

**Update ran clean end to end:** checksum → on-box DB dump
(`/var/backups/smtverification/pre-v2.10.0-20261027-054930.sql`) → stop → overlay →
frozen-lockfile install + two builds → 20 bootstraps + ops migrations (NOTICEs only, all
applied) → re-lock → Device ID → licence validate → install + anchor → start. Total window
~7 min.

**Verified live after start:** service active, NRestarts=0; `/api/health` status ok (DB 1 ms);
`/api/licence/status` valid 175 days; SPA 200; admin portal 401 (auth-gated); anchor
`/etc/smtverification/.last_verified` self-wrote at 05:52 (drop-in + chown fix working);
journalctl 0 EACCES/errors; server bundle mtime fresh (5.7 MB) and served SPA bundle contains
"Bulk Edit"/"Edit Selected"/"duplicate" — v2.10 UI confirmed served. Operator PCs need only a
browser reload.

**Post-deploy repo state:** everything committed at `29b966f`/tagged `v2.10.0` per the deploy
requirement (packaging ships from a tag); only this decision-log entry remains uncommitted.

## [2026-10-27] Client PC cleanup — stale files removed after full backup [VERIFIED]

- **Backup first off-box** (user-approved procedure): everything destined for deletion tarred on
  the client, scp'd to `backups/client-cleanup-20261027-<hhmmss>/` (649 MB, SHA256SUMS verified,
  MANIFEST.txt lists every path + reason). Nothing was removed before its copy verified.
- **Before removing, each candidate was checked** against: the v2.10.0 release package contents
  (stale = absent there and absent in the repo tag), references in `setup.sh`/`lock-app-dir.sh`/
  `rotate-db-password.sh`/the systemd unit (none), running processes (Anydesk pipes and X locks
  in /tmp left untouched, user session dirs untouched), and data value (customer report PDF and
  the Sep-30 SQL dump are real data — copied off-box before removal).
- **Removed (26 items, ~2.6 GB on disk, 26G→24G used):** app-dir remnants absent from the shipped
  package (test.txt, repo.txt, tree.txt, setup-db.sh, prisma/ + prisma.config.ts, .playwright-mcp/,
  feeder-verification/ 2.9M, testing/, .env.bak-20260827-171913, backups/pre-upgrade-20260922-034416/
  incl. its 23 MB Sep-22 app tar — kept `.gitkeep`); home leftovers (v2.7.0 + v2.8.0 release
  tarballs/sha256s/updaters/deploy logs, update-v2.9.0{,-retry}.logs, ubuntu-log-tree.txt,
  ubuntu-log-export-20261001.zip 311M + ubuntu-log-export/ dir 2.2G (Oct-1 support diagnostics),
  SMT_Report_SMT_20261005_000132.pdf (real report data, absent from the fs archive),
  backup-2026-09-30T20-30-00-001Z.sql (old DB dump)).
- **Kept on purpose:** `ucal-v2.9.0.lic` (licence copy the updater defaults to), the v2.9.0
  rollback set (tarball+sha256+updater — rolling back one release wants the previous package, DB
  is forward-compatible with additive migrations), the v2.10.0 package set, all user folders
  (Desktop/Documents/Music/…), `/tmp` entirely (live Anydesk pipes + X session locks),
  `/var/backups/smtverification/*` (system-managed dumps including today's pre-v2.10.0 one),
  logs/exports/report-archive, and `smt-demo-report-106.pdf` (IS part of the shipped v2.10.0 tree;
  repo follow-up if it should be pruned at source).
- **Verified after cleanup:** service active (no restart needed, up since 05:52), healthz 200 +
  health ok, licence valid, SPA 200, licence anchor self-wrote at 06:22 (runtime permissions
  intact), journalctl 0 errors/EACCES, app dir top-level now exactly the shipped + runtime set.

## [2026-10-27] Client audit-chain full-walk verification [VERIFIED]

- **Ran `verifyAuditChain()` on the live client DB** (read-only; as `smt-app` via tsx with the
  app `.env` sourced; no secrets printed). Operational gotcha: tsx as `smt-app` fails
  `EACCES: mkdir /tmp/tsx-997` whenever a root-owned `/tmp/tsx-997` exists from a root tsx run —
  remove it first, and re-`chown smt-app` `logs/` afterwards.
- **Result:** 6,267 total rows, 4,309 chained (`chain_hash` non-null), 4,022 verify OK,
  **287 mismatches — ids 1–321 only**, newest mismatch 2026-09-03T04:32:59Z, chain reports
  `brokenAt` id 1 (2026-08-23). **No mismatch after id 321.**
- **Interpretation — expected legacy anomaly, not new corruption:** the pre-v2.9.0 rows were
  signed under a key/content state that no longer exists on disk (the documented #463/#464
  concurrent-writer anomaly from the Aug-30 Module-10 deploy window). The mismatch band ends at
  id 321 and every later row verifies against the current key — including the two rows appended
  live during today's checks (6,265 → 6,267, both chained OK). Per policy, no re-anchoring or
  rehashing was performed (that tool was deliberately pruned — see the 2026-08-30 chain-break
  entry): the acceptable formal-audit answer remains documented re-anchoring with client
  sign-off, not silent rehash.

## [2026-10-27] Full-system health check — dev + client ("check all working") [VERIFIED]

- **Dev (localhost:3000):** healthz 200; licence valid; `/api/health` status ok (DB 1 ms).
- **Client (192.168.10.114:4000):** service `active`, NRestarts=0 (up since 05:52); healthz 200;
  `/api/health` ok; licence valid (175 days); SPA 200; admin portal page 200 with `/api/admin`
  API 401 (auth gate intact); licence anchor self-write fresh (06:31); journalctl 0
  errors/EACCES; archive retry loop silent; `/duplicate` route literal present in the served
  server bundle; `report_output_settings` = archive_enabled=t, backup_enabled=t, backup_schedule
  02:00, fail_policy=allow → the scheduled 02:00 DB backup (dir `/var/backups/smtverification`)
  is configured from the v2.10.0 feature.
- **Auth path proven layer-by-layer** (no real client user credentials available, and none were
  invented or reset): `/auth/login` requires `{username, password, role}` — missing role → 400
  `auth_invalid_payload` (identical on dev); with role → JSON parse → role validation → DB
  lookup → bcrypt → fail-closed 401 `auth_invalid_credentials`; `/api/auth/me` 401 unauthed;
  `POST /api/auth/logout` 200; unauthenticated `POST /api/boms` 401. Not a defect but worth
  knowing: the client replaced the bootstrap accounts (qa1/operator2/admin1/storekeeper1) with
  real employee-ID users (numeric operators, qa `4052`, admin `Abhishek_Atole_17`) —
  CREDENTIALS.txt is stale on this point and their passwords were rotated at delivery, so the
  shipped bootstrap lists cannot log in here. The failed localhost probes left a few
  `login_events` failure rows; left as-is (genuine auth telemetry, no user matched).
- **Incident, owned and fixed:** a stray `chmod 700 /tmp` slipped into one login-test heredoc
  (intended for the cookie-jar perms) and ran as root on the client at ~06:14, flipping /tmp to
  0700 for ~20 min — non-root processes (incl. `smt-app` tsx) could not create files there.
  Restored with `chmod 1777 /tmp`, verified `drwxrwxrwt` + smt-app writable; AnyDesk (4 procs)
  and the desktop session stayed up the whole time; journalctl clean throughout. Rule going
  forward: never bare-chmod /tmp on the client; cookie jars get `chmod 600` explicitly.
- **State after the round:** dev and client both green; no temp users/BOMs/files left anywhere
  (cookie jars and tsx scratch removed on both sides); audit chain verified as above; repo clean
  except this log.

## [2026-10-27] Bulk edit redesigned to a field-picker panel (+ shared Select fix) [VERIFIED]

- **Design change (user-chosen among 3 options):** the v2.10 bulk-edit modal — one flat
  4-column grid of 23 raw inputs — is now a **field-picker panel** in `bom-detail-v2.tsx`: open
  with no fields, "+ Add field…" dropdown grouped Identity / Sourcing / Other, one editable row
  per added field (label + value + remove ×), live summary line **"Will overwrite N fields
  (labels) on all M selected items"**, Apply button labelled `Update M items — N fields`
  (disabled until a filled row exists). Escape now closes the bulk edit/delete/perm-delete
  panels; state resets on open and after apply. `PATCH /api/bom-items/:id` loop unchanged.
- **Real bug found while testing:** the 23-item Radix Select listbox rendered **830 px tall and
  off-screen (y = −460)** at the stock 1280×720 viewport — the shadcn cap class
  `max-h-[--radix-select-content-available-height]` is Tailwind-3 var syntax and is a no-op
  under Tailwind 4, so Radix flipped the unbounded listbox above the viewport. Any operator
  with a small window was going to hit this with ANY select of this component. Fixed the shared
  `components/ui/select.tsx` default to the Tailwind-4 var shorthand
  `max-h-(--radix-select-content-available-height)` and capped the bulk-edit picker instances
  to `max-h-80` (scrollable). Listbox verified on-screen afterward (y=351, h=320).
- **Verified live on a `Z_TEMP-BULKEDIT-1` throwaway BOM (2 items, supervisor `engineer1`):**
  add Ref Location → "R5,R6-C7" and Required Qty → 5, applied once — both rows' values changed
  in the table (1/2 → 5, R1/C2 → R5,R6-C7); reopen shows the reset empty state; remove-row and
  summary-count behaviours verified. Cleanup: temp BOM + items hard-deleted (0 rows left).
- **Dev-side account touch-ups needed for the test run (local only):** restored `engineer1`'s
  password_hash to the documented `engineer123` value (it had drifted) and cleared
  `must_change_password` on the seeded operator1; client DB untouched.
- **State:** FE 144/144 tests pass, repo-wide tsc clean (all 3 artifacts + libs). Screenshots in `/tmp/opencode/bulkedit-*.png` (not committed). Deployment: code only;
  the client keeps running the v2.10.0 build until the next release.

## [2026-10-28] Admin portal UI upgraded — dashboard + chrome, premium dark console [VERIFIED]

- **Scope (user-chosen):** chrome + Overview only — design tokens, AdminShell, AdminNav, the
  shared MetricCard/StatusDot/MiniChart/ActivityFeed components, and a redesigned Overview.
  The other 13 admin pages keep their own panel colors (#111827 family, unchanged) so the whole
  portal stays coherent; their code and flows are untouched.
- **New `src/admin/theme.ts`** — single palette + panel/heading/chip style constants for the
  admin chrome. Neon `#00ff88`/`#00d4ff` accents softened to emerald `#34d399`/sky `#38bdf8`
  with soft-alpha fills; tabular-nums on all metrics.
- **AdminNav** rebuilt: 14 items grouped into OPERATIONS / SYSTEM / SECURITY / TOOLS with real
  lucide icons per item (was: 14 identical ◉ emoji rows), active state = accent tint + 2px bar
  + `aria-current`, scrollable list with the Lock-session footer pinned below it.
- **Overview** redesigned (logic untouched): eyebrow + "Command Center" header with a live
  synced chip, responsive KPI grid (`auto-fit minmax` — the old fixed 4-col broke narrow),
  login activity panel with the 7-day bar chart, storage breakdown with a real empty state,
  audit feed + recent logins with outcome chips, integrity panel, quick actions with icons.
  All data wiring (useAdmin, CSV export, navigation) preserved verbatim.
- **Shared components:** props unchanged (DataManagement/Performance/SystemHealth keep using
  them); MetricCard got icon chips + baseline dot + hover border, StatusDot halo rings,
  ActivityFeed bordered rows, MiniChart gradient bars / glow line.
- **Two layout bugs found in the live screenshot and fixed:** (1) the sidebar footer overlapped
  the last nav items — the sections wrapper needed its own `overflowY:auto` (nav no longer
  scrolls as a whole); (2) the localStorage panel rendered an empty box when `byModule` was
  `{}` — empty-state condition widened. Both re-verified in the browser.
- **Verified live** (dev, via a `ZTEMP-ADMIN-1` temp admin created for this round and deleted
  after — user + its 2 login_events rows removed; its chained audit rows stay): login through
  the portal route, Overview renders with all KPIs/panels, License/Health/Integrity/Data pages
  reachable through the grouped nav on the new chrome, only console error is the expected
  pre-login `/api/admin/auth/me` 401. FE 144/144 pass, tsc clean. Screenshot:
  `/tmp/opencode/admin-overview.png`.
- Not touched: AdminLogin/AdminFirstRun pages, the other 12 pages, admin backend. Deployment:
  dev-only until the next release build.

## [2026-10-28] Session report PDF: real UCAL logo embedded ("logo is not there") [VERIFIED]
- **Complaint:** the session-report PDF header showed a drawn white box with "UCAL" text — the
  client wants the real UCAL mark in the report they print (`smt-demo-report-106.pdf` is a session
  changeover report, SMT_20261021_001209 dev-side confirmed the same renderer).
- **Root cause:** `renderSessionReportPdf` deliberately drew a placeholder because the server once
  assumed no image asset on the client PC — but the server already serves the SPA bundle from
  `STATIC_ROOT` (default `../../feeder-scanner/dist/public`), which ships `assets/ucal-logo.png`.
- **Fix (`845d795`, sessions.ts only):** per render, read the logo PNG once
  (`STATIC_ROOT` ?? bundle-relative default → `assets/ucal-logo.png`, `fs.promises.readFile`);
  `drawHeaderBand` draws it over the existing white rounded plate (`doc.image`, fit 30×30 inside
  the 36pt plate); on unreadable asset → pino warn + the old drawn fallback, so the report never
  fails. The PNG is 2048×1935 RGBA (~47% transparent, green/navy/gray mark) — embeds cleanly.
- **Verified:** fresh render of dev session 1209 → 94.9 KB (was 6.6 KB), `pdftoppm` → PNG: real
  UCAL logo in the band; info grid, component table, legend, splicing records, sign-off blocks,
  footer all render unchanged. Backend unit tests 527 passed / 61 files (integration files skip
  without `DATABASE_URL_TEST` as documented).
- **Archive caveat (by design):** `GET /sessions/:id/report/pdf` serves archived canonical bytes
  first — sessions submitted before this fix keep serving the logo-less bytes; new submissions
  (and unarchived re-renders) carry the logo. Re-rendering old archives would violate the
  archive-immutability design, so it is not done.
- **Dev-note:** dev API :3000 runs under `smtverify-api.service` (systemd, auto-restart via
  `/usr/local/bin/start-smtverify-api.sh` from the built `dist/index.mjs`) — killing the process
  mid-session triggers an instant respawn; rebuild the bundle BEFORE killing to make it pick up
  changes. A separate ad-hoc background instance just EADDRINUSEs.
- Deploy: dev-only until the user approves a release build (v2.10.1 candidate).

## [2026-10-29] Admin Report Output: network-mirror "invalid location" noise fixed [VERIFIED]
- **Complaint:** the network-mirroring option on the admin Reports page "shows invalid network
  location continuously".
- **Reproduced live** (dev, temp admin `ZTEMP-ADMIN-R2` — created for this round, hard-deleted after
  with its 2 login_events rows; chained audit rows stay): with the mirror checkbox enabled but no
  folder saved, the Archive Health panel rendered a persistent red
  `Network mirror — not configured · not writable (not configured)` line on every load, and saving
  a Windows-style path (`\\NAS-SERVER\reports`) showed the bare machine code `invalid_network_root`.
- **Three compounding causes:**
  1. `admin/api.ts` `call()` preferred the machine `error` code over the human `message` —
     handlers that send both showed the code string. Flipped to `message ?? error ?? statusText`
     (no FE code depends on the message being the code — grep-verified).
  2. The mirror checkbox enables instantly with no folder (by design, PATCH `mirrorEnabled` alone),
     and `checkArchiveDestinations` then reported the unconfigured root as `ok:false "not
     configured"` — rendered as a red not-writable alarm. Now: health line renders this exact state
     (no path + error "not configured") as amber guidance "turned on, but no folder is set yet",
     and an amber banner under the mirror section says reports are going only to the primary root
     until a folder is saved.
  3. Windows/SMB-style paths got a bare "must be an absolute path." — the server now appends the
     actual recipe: mount the share (cifs) and enter its mount point (e.g. /mnt/nas/reports).
- **Bonus:** a successful save now refreshes the health panel immediately (previously it kept the
  stale amber/red line until the admin pressed Refresh).
- **Verified in the browser:** unconfigured state → amber guidance + banner (no red alarm);
  `\\NAS-SERVER\reports` → full friendly message; `/tmp/ucal-mirror-test` → "Saved." + health line
  green `writable · /tmp/ucal-mirror-test` instantly; cleared → back to amber guidance instantly.
  Dev settings restored to the original state (mirror on, root null); `/tmp/ucal-mirror-test`
  removed. FE 144/144, api-server unit 527 passed, both tsc clean. Screenshot:
  `.playwright-mcp/mirror-fix-verified.png` (not committed).
- **On the client:** the real fix for the user's NAS is: mount the share on the server host, e.g.
  `sudo mount -t cifs //NAS-HOST/SHARE /mnt/nas` (fstab entry for boot persistence), then enter
  `/mnt/nas/ucal-reports` as the network root — Save probes it immediately, so a wrong mount or
  permission is caught at save time, not at first submit.
- Commit `e75715c`; v2.10.1 re-tagged on it (release not yet deployed — client still unreachable
  from this network as of Oct 28 evening).

## [2026-10-29] Auto-submit sweep verified end-to-end ("does it actually work") [VERIFIED]
- **Mechanism under test:** `autoSubmitStaleSessions` (admin-background-jobs) — runs at API boot +
  every 10 min; an active session idle >4h (greatest of start/last-scan/splicing-submit/handover-
  acceptance, in the UTC-wall-clock domain the columns are written in) is resolved without an
  operator: 0 verified feeders → terminal `incomplete` (BOM snapshot frozen, missing count frozen);
  partial load → `pending_qa` via the human submit path with forceQa when feeders are missing.
- **Live test on throwaway data** (BOM `Z_TEMP-AUTOSUBMIT-1` id 52 + sessions 1221/1222, backdated
  5h idle): restart of the dev API triggered the real startup sweep.
  - 1221 (no scans): → `incomplete`, `auto_submitted_missing_count=2`, end_time set, BOM snapshot
    frozen, QA notification "auto-closed as incomplete (0 of 2 feeders verified)", audit
    `SESSION_AUTO_SUBMITTED_STALE` (row 2428), report archived primary=ok mirror=skipped.
  - 1222 (1 of 2 feeders verified): → `pending_qa`, missing=1, QA notification "auto-submitted
    incomplete (1 feeder missing); QA review required", audit row 2429, report archived ok.
  - The 1221 archive PDF is 94.5 KB with an embedded image XObject — the logo fix is confirmed on
    the REAL submit-time path too (previously only proven on direct renders).
- **Gotcha hit during setup:** backdating fixture rows must use the same clock domain as the sweep
  (`(now() at time zone 'utc') - interval '5 hours'`) — a local-time backdate reads as ~30 min idle
  and is silently not stale (by design; the query's comment documents this exact trap).
- **Cleanup:** sessions/scans/notifications/archive rows+files/BOM 52+items hard-deleted; audit
  rows 2428/2429 remain (chain, append-only). No other session touched — real dev session 1220
  (operator SURAJ GURAV, closed + archived) was live in the same window and was not affected.
- No code change needed — the feature works. v2.10.1 release unaffected (already re-tagged 151c6c9).

## [2026-10-30] Auto-submit window 4h -> 5h, operator-scan framing ("not scanning for 5h") [VERIFIED]
- **User rule:** if the session's operator is not scanning anything for more than 5 hours, the
  session auto-submits. `AUTO_SUBMIT_IDLE_MS` raised 4h -> 5h (`888ec0c`); audit wording and the
  integration-test comments follow the constant, so nothing else hardcodes the old number.
- **Semantics kept:** scan activity is the operator's heartbeat and the primary signal. Splicing
  submit + handover acceptance stay in the staleness GREATEST as floor-safety: they pause the
  clock for work that sits between scans and (critically) stop a handover accepted minutes before
  a sweep tick from being submitted to QA right after acceptance. A scanless-5h session with none
  of those events is still swept exactly per the user's rule; start_time is the floor before any
  scan exists.
- **Verified live** (dev, th/rowaway BOM `Z_TEMP-AUTOSUB-2` id 53 + sessions 1223/1224, restart ->
  startup sweep): 4h30 idle → still `active` (would have been swept under 4h — the threshold
  really moved); 5h30 idle → `incomplete`, missing=1, QA notification "auto-closed as incomplete
  (0 of 1 feeders verified)", audit row 2433 says "over 5h", report archived primary=ok.
- **Cleanup:** sessions/notifications/archive row+file/BOM 53+item hard-deleted; audit row 2433
  stays (chained). A first cleanup attempt failed inside a single psql -c transaction (bigint ||
  text type error rolled back the deletes) — rerun statement-by-statement, verified 0 leftovers.
- Tests: api-server unit 527 passed; FE untouched (label is hour-agnostic). The 5h rule ships in
  v2.10.1 — re-tagged + repackaged on this commit; client deploy still pending (site offline).

## [2026-10-30] Session-report Approvals & Sign-off reformatted [VERIFIED]
- **User request:** reformat the approvals section of the session report. The old layout was four
  small cards with the printed name sitting ON the signature line (reading as a pre-signed
  signature), a generic "Name / Signature / Date" hint repeated under each card, no dates, and an
  empty PRODUCTION MANAGER card that looked unfinished.
- **New layout (commit after 5h-window round):** one formal table styled like the report's other
  tables — navy title bar + header row `Role | Printed Name | Signature | Date`, zebra rows.
  - Signature column = blank ruled writing line for wet ink.
  - Printed names in the system data column; unknown role → "—" (Production Manager stays as a
    protocol slot, not a broken-looking empty card).
  - Dates prefilled from the session where a role maps to an event: supervisor/operator get the
    start day, QA engineer gets the completion day (end_time is set by the QA confirm / close);
    roles without an event show "—". honouring "dates filled from session data where known".
- **Verified:** fresh render of archived-mirror session 1209 (94.7 KB, one page, no regressions in
  header/info grid/verification/legend/splicing sections). No other render surface has an approvals
  block (single source). Backend tests 527 passed. Ships in v2.10.1 — tag moved + repackaged.

## [2026-10-30] FPY report classification checked ("incorrect/false -> fail, successful -> pass") [VERIFIED]
- **Rule confirmed in code + live data:** PASS = pass/alternate_pass/manual_pass (alternate = BOM-approved
  MPN2/3, deliberate); FAIL = every other real verdict — mismatch, feeder/bom_item/component not found,
  incomplete BOM item, validation error (the "incorrect and false screens"); legacy NULL verdict rows join
  neither bucket. FPY = pass/valid. Verified per-day against the DB: e.g. 09-20 4/4=100%, 09-23 1 of 5=20%,
  09-17 3 of 5=60% — the endpoint matches the SQL day-by-day.
- **Latent misclassification fixed (a6171b7):** the pipeline's free-scan success writes
  `pass_free_scan`; the report SQL excluded only `unvalidated` (a value the pipeline never writes), so a
  successful free-scan read landed in VALID ∧ ¬PASS = FAIL, dragging FPY/OEE-quality/KPI down. Now a shared
  validity rule (`isValidScanResult`, plus the SQL helpers) excludes free-scan reads from every denominator,
  and the three periodic defect counters also stop treating unverified rows as defects.
- **Endpoints verified live after rebuild+restart** (auth qa/supervisor roles only; operator rejected):
  GET /api/reports/fpy custom Sep–Oct range and full-year range both correct against raw SQL.
- Tests: new classification suite (4 tests) + backend 531 passed. Change is release-bound -> v2.10.1
  re-tagged and repackaged; client deploy still blocked on site reachability.

## [2026-10-30] Client deploy v2.10.1 executed at 192.168.10.114 [VERIFIED]
- **User-ordered deploy**, site came online (ping OK, SSH BatchMode + sudo-NOPASSWD to \ucalelectronics98).
- **Off-box backup first** → backups/client-pre-v2.10.1-20261030-042147/: app tar 31.6 MB (excl node_modules/.env/
  CREDENTIALS/backups), pg_dump custom-format (verified with pg_restore --list) + pre-uptime service state
  (active PID 2724, healthz 200) + SHA256SUMS. Secrets NOT copied off-box. Remote /tmp copies removed.
- **Update ran** (update-client-v2.10.1.sh, staged checkedsum-verified bundle): client-side DB safety-net
  backup /var/backups/smtverification/pre-v2.10.1-20261030-042251.sql (18M); stop → overlay → pnpm install
  --frozen-lockfile → api+FE rebuild → 21 lib/db bootstraps + migrations 0003–0014 all applied cleanly →
  re-lock. Device ID unchanged (5da2fe5b…ba49), licence valid true, daysRemaining 172 (until 2027-04-19),
  installed to /etc/smtverification/app.lic (440 root:smt-app).
- **Post-verify:** service active; healthz 200; /api/licence/status valid 172d; SPA 200 text/html; app dir
  re-locked; journal 0 error/fatal in the first 20 min. Feature presence in the running build: approvals
  sign-off table ✓ (dist grep "Printed Name"), FPY free-scan fix ✓ (pass_free_scan in bundle), report
  logo assets ✓ (ucal-logo.png in dist/public + renderer), 5h auto-submit window ✓ **verified by runtime
  eval on the client: window_hours:5 sweep_mins:300**.
- App LAN URL to workers: http://10.42.0.1:4000 (unchanged). Rollback anchors: dev-box backup bundle above
  (+ on-client pg restore dump). NAS CIFS mirror setup still pending user's host/share/credentials.

## [2026-11-01] Client engineer1 login fixed; two items parked for next window [PARTIAL]
- **User report:** cannot log in as "engineer" on the client. Path: response-time and journal evidence
  showed bcrypt ran (≈400 ms responses) and the operator login worked, so the failure was account
  state / password, not the app. DB: employee_id=engineer1 had is_active=false AND must_change_password
 同时还=true; its password hash matched none of the seeded defaults (someone changed it at the client).
- **Fix applied:** is_active=true, must_change_password=false, password reset to a temporary
  Ucal#Eng2026Init1 (bcryptjs cost 12, hashed client-side from the client's own deps). Verified
  end-to-end: POST /api/auth/login (role supervisor) → 200 with full session payload. User should
  change the password from the app after first login.
- **My own churn made this round cost more attempts than needed:** an earlier silent reset run and a
  traced rerun generated two different dynamic passwords racing each other; the trace also printed the
  client's SEED_* seed-provisioning values into the local console. Recommend rotating SEED_* in the
  client .env at the next window. Login flow itself is correct (payload → lockout → unique-row pick →
  compare — all verified by test).
- **Audit gap found while diagnosing:** client login_events has NO rows after 2026-09-03 despite
  successful logins today — recordLoginEvent inserts are failing and the catch swallows them into a
  pino warn. Suspect client DB schema drift (created_at default or NOT NULL mismatch — client table
  predates the current bootstrap). NOT YET DIAGNOSED to root cause (client). Fix next window.
- **Cleanup pending (site dropped off network mid-round):** my diag scripts are still in the client
  /tmp (incl. try-final.sh / try-eng.sh which contain the temp password in plaintext) — remove on next
  window; they are root-owned and gone on reboot.

## [2026-11-02] Admin Performance page converted to realtime [DONE]
- Ask: `http://localhost:5173/infizent-control-9f4a2e/performance` should update itself instead of
  relying on the manual Refresh button.
- Choice: light polling, not SSE/websockets — the page's data is a daily-granularity rollup, so a
  30 s poll of the one endpoint it actually renders (`GET /api/admin/metrics/daily`) is fully live;
  nine SSE channels for daily buckets would be scope without payoff. Perf page now polls every 30 s;
  all other admin pages keep the existing manual loadAll path.
- Implementation: new `refreshDailyMetrics()` in use-admin-data.ts (re-fetches ONLY daily metrics,
  merges into state — not all nine loadAll endpoints); context type extended; Performance.tsx polls
  it every 30 s with a green pulsing `● LIVE 30s` / `PAUSED` toggle (reuses existing `adminPulse`
  keyframes) + "updated HH:MM:SS" stamp; Refresh button untouched.
- Verified: typecheck + 144/144 FE tests; browser check with a ZTEMP-ADMIN-PERF throwaway admin —
  timestamp advanced 11:14:06 → 11:14:36 → 11:15:06 (three poll cycles), LIVE chip pulsing, no
  console errors aside from the expected pre-login /auth/me 401; throwaway admin + its login_event
  row hard-deleted after.
- Side observation: the temp admin's SUCCESSFUL login wrote a login_events row on dev, proving the
  dev login_events path works — reinforcing that the client's silent login_events failure is
  client-local schema drift (still parked for the next client window).

## [2026-11-02] Access Control "Active Sessions" shows only live sessions [DONE]
- Ask: the Access Control page listed everyone who had EVER logged in while logged-out rows lingered —
  operators who closed their browser without logging out stayed listed as "active" for up to 7 days.
- Root cause: GET /admin/active-sessions matched refresh_tokens by `revoked_at IS NULL AND
  expires_at > now()` — but unrevoked tokens survive until the 7-day expiry unless the client
  explicitly logs out. Ending a session by closing the browser never revokes.
- Fix (one query): a live session rotates its refresh token at least once per idle window (the
  access-token TTL *is* the idle timeout, per Module 10.3), so the endpoint now also requires
  `issued_at > now() - (widest configured device idle window + 60 s clock slack)`, with the device
  timeouts read from security settings (end/store 1800 s, admin 900 s, default 1800).
- Verified live on dev: before the filter 10 unrevoked+unexpired tokens existed and 0 were younger
  than the window (pure ghosts); after: endpoint returned [] ; operator1 login → endpoint shows
  exactly [Operator 1]; admin force-logout → [] again. Admin portal sessions are stateless JWTs and
  were never part of this list (by design). 531 backend tests pass; temp admins cleaned up.

## [2026-11-02] Scan-to-reload QR (##RELOAD##) [DONE]
- Ask: a QR that, when scanned, reloads whatever page is on screen (operator refresh without walking
  to a mouse/keyboard).
- Design: mirrors the existing ##ACCEPT## sentinel — RELOAD_TOKEN = "##RELOAD##" in
  src/lib/accept-token.ts. Rather than patching every scan field, installScannerReloadWatcher()
  (called once from App.tsx) buffers document-level keystrokes at CAPTURE phase: keyboard-wedge
  scanners type the QR text as a fast burst ending in Enter; a 300 ms silence window flushes the
  buffer so normal typing can never assemble the token. On a match, the Enter is swallowed
  (preventDefault + stopPropagation BEFORE field handlers) so no submit/verification/API call fires
  on the sentinel value, then window.location.reload() runs. Works on every page, even without a
  scan input focused (mounted at app root, app-wide).
- PrintLabels page gained a "Reload Page QR" card (QR image + copies + Print PDF + Send to Zebra,
  same pattern as the ACCEPT barcode card; caption "RELOAD / REFRESH"); numbering of following cards
  shifted (Machine → 3, Feeders → 4).
- Verified in the browser: marker variable set → burst "##RELOAD##"+Enter → marker gone (fresh JS
  context = reload); negative controls ##ACCEPT## burst, feeder-ID "M1-004" burst, and token typed
  across >300 ms gaps all left the page un-reloaded. Card render + PDF/Zebra buttons confirmed on
  the Print Labels page (Zebra print path exercised only down to signature — no Zebra printer on
  dev). 144/144 FE tests, typecheck green. Temp admin cleaned up.

## [2026-11-12] Full-repo ponytail audit [REPORT ONLY — no code changed]
- Ask: whole-repo quality audit (2 background explore subagents died on the usage limit; the
  entire sweep was done directly with targeted reads + greps + dev-DB counts).
- Verdict: load-bearing paths solid (fail-closed auth, scan tx idempotent retry, licence gate,
  trash/backup safety, report serving). 11 findings: 2 MUST (31 direct insert(auditLogsTable)
  sites bypass the HMAC chain — verifier skips NULL chain_hash rows; DELETE
  /sessions/:id/scans hard-wipes scan evidence operator-allowed with no audit row), 3 SHOULD
  (verifyAuditChain full-table read + no audit_logs retention; GET /api/sessions unbounded incl.
  bomSnapshot; session-create check-then-insert race), 6 LEAN (~1,300-line dead /verification/*
  write stack + ScanValidationPipeline — zero production callers, dev DB changeover_sessions=0
  and feeder_scans=0; 15 stale .js git shadows ~800 lines; 6 always-pass scripts/ci stubs;
  duplicate utils/logger; unused qrcode+@types/qrcode; store-inward.tsx + middlewards/).
  Lean total ~2,100+ lines + 2 deps. NOT findings (checked, deliberate): handover re-notify
  bound, auditLog swallow-on-fail, NODE_ENV-gated test routes, localStorage contents, app.ts
  auth chain, backup prune, report-path traversal, scan race retry.
- Next: user picks which findings to fix. Client-site parked items unchanged (diag scripts,
  login_events inserts, SEED_* rotation, NAS mount).

## [2026-12-08] Admin "Security Settings: No settings row found" on the client server — GET self-heal
- **Symptom.** Access Control → Security Settings showed `No settings row found.` on the server
  (client PC, `ucalelectronics98@192.168.10.114`); dev DB had the row.
- **Root cause.** The only INSERT for the `security_settings` single row is in
  `lib/db/drizzle/0018_module10_devices_security.sql`, and **no script runs that file**:
  `setup.sh`/`deploy-client.sh` do `drizzle-kit push` (creates the table from the schema, no seed
  row) + `migrations/ops/0003,0004` + the `lib/db/src` bootstrap loop (no security-settings
  script), and `update-client-*.sh` applies `migrations/ops/000[3-9]|001[0-9]` + the same loop.
  So a fresh server has the table and zero rows → `GET /admin/security-settings` returns
  `{settings:null}`. Dead end by design: the UI renders the Save button only when `settings` is
  truthy, so the PATCH upsert (which *does* guard against the missing row) could never be reached
  from the page.
- **Fix.** `GET /admin/security-settings` now seeds the row when absent
  (`insert … values({id:true}).onConflictDoNothing()` + re-select), mirroring the guard PATCH
  already had; comment in `admin.ts` records why. Server-side one-liner for the live box
  (`INSERT INTO security_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;`) — the box was
  unreachable (SSH timeout) from the dev machine at the time, so the code fix lands with the next
  update run instead.
- **Verified.** New `admin-security-settings-seed.test.ts` (existing row → no insert; empty table →
  insert + re-select), full api-server suite 533 passed / 21 files skipped, `pnpm run typecheck`
  green. Skipped: an ops migration for the seed — update scripts would apply it but setup.sh and
  deploy-client.sh only run ops 0003/0004, so the runtime self-heal covers every path anyway.

## [2026-12-08] Download BOM — full-fidelity csv/xlsx export that round-trips through import
- **Ask.** Download a BOM as configured in the system ("the updated ones") — the existing
  `POST /api/reports/export` `reportType=bom` only flattens 7 UI columns and is a *report*, not
  the configured data.
- **New endpoint.** `GET /api/bom/:bomId/export?format=csv|xlsx` (`routes/bom.ts`), roles
  operator+ (same as `GET /bom/:bomId`, incl. the operator/locked-revision guard), no step-up —
  a read. Live items only (`isDeleted=false`, `deletedAt IS NULL`), ordered by the shared
  `BOM_ITEM_ORDER` constant extracted from `GET /bom/:bomId` so screen and download cannot drift.
- **Round-trip contract.** Headers are the FIRST alias of each `HEADER_ALIASES` key — exactly
  what `sheetRowsToItems` reads — so the file re-imports via import/re-import without column
  loss. Columns the sheet parser cannot read (itemName, dnpParts, supplierN/partNoN, action) are
  deliberately NOT exported: a non-round-tripping column would silently drop on re-import.
  Legacy fields backfill the new ones (`ucalIntPn`, single `mpn`, `package`, `reference`,
  numeric `quantity` → "25.00" emits "25"), so pre-split rows download complete. CSV uses
  minimal RFC-4180 quoting (inverse of `parseCsvRows`); xlsx writes every cell as text (a
  numeric cell is how Excel eats leading zeros). Filename:
  `BOM_<sanitized-name>_rev<N>_<date>.<ext>`; audited as `BOM_EXPORTED` (added to the
  `AuditEvent` union — a read, but the only record the data left the box).
- **UI.** BomCard dropdown ("Download XLSX/CSV", next to Re-import) and the BOM detail action
  row — plain same-origin `window.location.href` navigation, so the `smt_token` cookie rides
  along; no fetch plumbing. Vite HMR served them; no renderer rebuild.
- **Verified.** New `bom-export.test.ts` (5 tests): CSV **and** XLSX responses fed back through
  `parseCsvRows`/`parseBomWorkbook` → `sheetRowsToItems` reproduce both fixture rows exactly
  (commas/quotes/newlines, all 8 make/MPN pairs, a legacy-columns-only row), plus 400/404/401;
  full api-server suite 64 files / 538 passed; typecheck green; frontend 19/144 green. Live on
  the dev box after `build:server` + service restart: no-format → 400, csv → 200 with pinned
  headers, xlsx → 200 `PK` zip.
- **Test note.** superagent decodes an unknown mime with the utf8 TEXT parser, which corrupts
  the zip; the test attaches a raw-bytes custom parser (`.buffer(true).parse(binaryParser)`).
  `systemctl restart smtverify-api` times out because the node process exits slowly on SIGTERM —
  a plain `kill <MainPID>` works (unit is `Restart=always`, NRestarts=1868).
- **Skipped (named).** Bulk "download all BOMs", PDF (the reports BOM export covers it), UI
  render tests for the two link groups, exporting trashed items.

## [2026-12-08] `pnpm verify` green — three shared-scratch-DB integration flakes, each a different class
First full `pnpm verify` run failed, and each re-run failed a DIFFERENT file — the signature of
cross-file interference in the one scratch DB all36 integration files share, not of any product bug.
Three runs, three root causes, all fixed in the tests:

1. **`auto-submit-stale.test.ts` — the fixture didn't follow the constant.** Commit `888ec0c`
   widened the idle window 4h → 5h, but the "just past the window" fixture stayed at 4.5h — now
   INSIDE the window, so the session correctly stayed `active`. The edge is now derived from the
   exported `AUTO_SUBMIT_IDLE_MS` (window + 30 min), so the next threshold change cannot rot it
   again. Header/describe text updated off the same constant.
2. **`loading-interlock.test.ts` — hardcoded session id 1 is somebody else's fixture.**
   `role-access-matrix.test.ts` and `pentest-findings.test.ts` probed `/qa-queue/1/*` etc. to test
   ROLE gates (their own comments assumed "session 1 does not exist"). Under `verify.sh` id 1 is
   whichever file created the run's first session — in the failing run it was interlock's
   `partialId`, and a role probe that PASSES then does the work: `manual-confirm`/`complete` write
   `qa_confirmed` with an **id-only WHERE**, flipping interlock's session between its PATCH and
   its read. All hardcoded ids in both files are now `99999999` (unallocatable). Safe for every
   assertion shape: the role gate answers 403 before any lookup, allowed roles get 404, and
   `requireLegacySessionOwnership` answers 404 (not 403) for a missing session. Comment at the
   `CASES` table explains why the id must stay unallocatable.
3. **`bom-reimport.test.ts` — a table-wide migration script running in parallel.**
   `backfill-bom-snapshots.test.ts` spawns the REAL `scripts/backfill-bom-snapshots.ts --apply`
   (that is the point of the file — it tests the script's SQL filter, not a copy), and the script's
   filter is exactly "terminal AND `bom_snapshot IS NULL`" — i.e. the warned-fixture's own state.
   It froze the completed/incomplete fixtures mid-file: a cancelled session warns regardless of its
   snapshot (still listed), a completed one stops warning once frozen — hence `['76']` vs
   `['76','77']`. The two warned tests now re-null their own fixture's snapshot immediately before
   the preview, shrinking the race from "the whole file" to the gap between one UPDATE and one
   request. No other test file asserts on foreign snapshot state, and the only other `exec`-spawning
   file (`loginChangeoverFlow`) is scoped to its own bomId/userId.

**Verified:** `pnpm verify` exit 0 end-to-end — typecheck, api-server unit 64 files/538 passed,
integration **36/36 files** (525 passed, 13 skipped), frontend 19/144. First run where every
integration file passes. Skipped (named): serializing the integration pool (`--no-file-parallelism`,
+~5 min) — the observed interference classes are fixed at their sources instead; revisit if a new
shared-DB race appears.

## [2026-12-15] Client deploy v2.11.0 at 192.168.10.114 — one grant was blocking pg_dump [VERIFIED]
**Deployed** tag `v2.11.0` (commit `7594655`, 12 commits past v2.10.1) to
`ucalelectronics98@192.168.10.114`, app `/home/ucalelectronics98/smt-verification`,
`http://192.168.10.114:4000`. Built the tarball here (`scripts/package-release.sh v2.11.0`),
scp'd it + `.sha256` + `update-client-v2.11.0.sh` to the client home, ran the update script
with sudo — same flow as v2.10.1, no new procedure.

**Blocker (first run aborted before any change — the script's own safety net worked):**
`pg_dump` died with `permission denied for table splicing_lock_state` on the ACCESS SHARE
LOCK. Owner audit (`pg_class`/`pg_roles`) showed **every** public table owned by `smtverify`
except `splicing_lock_state`, owned by `postgres` — that bootstrap had been run by hand as the
superuser on this box at some point, so the app role never got the grant (it never bit before
because nothing queries that table at runtime; only pg_dump's blanket LOCK does). Fix, applied
as postgres: `GRANT SELECT, INSERT, UPDATE, DELETE ON splicing_lock_state TO smtverify;` plus
`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO smtverify;` (no non-smtverify
sequences existed — belt and braces). A fresh install does not have this drift: the bootstrap
runs as the app role there.

**Verified after update:** service `active`, NRestarts=0 (up since 17:27 IST); `/api/health`
`status:ok` with db ok; `/api/licence/status` `valid:true`, 126 days (key `64DAE7DC`, until
2027-04-19, Device ID `5da2fe5b…` unchanged); SPA serves the NEW bundle
`assets/index-Cb8l7me1.js` (was `index-CSY2_Kj9.js`); POST `/api/auth/login` without
`X-Requested-With` → 403; unauth `/api/bom` → 401. Pre-update DB backup
`/var/backups/smtverification/pre-v2.11.0-20261215-172351.sql` (22 MB, completion marker
present); the 0-byte file left by the aborted first attempt was deleted. `migrations/ops`
0003–0014 all applied idempotently (existing relations skipped, no errors), app dir re-locked
`root:smt-app`.
