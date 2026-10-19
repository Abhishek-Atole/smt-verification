# flow.md — how the system actually works

As-built code flow, traced from the source. Companion to `decision.md` (which records *why* each choice was
made); this file records *what the code does*, so a change can be reasoned about without re-tracing it.

**Legibility convention:** sections marked ✅ were traced against the running system in this repo (code plus a
live API/browser check). Sections marked ⚠️ are mapped by route/status only — the internals have not been
traced yet. Do not treat ⚠️ as authoritative; verify before relying on it.

Last traced: **2026-10-19** (signed file licence gate). Earlier sections carry their own trace dates;
a section older than the code it describes is a bug in this file.

---

## 1. Runtime topology ✅

| | Dev machine | Client PC |
|---|---|---|
| API | `smtverify-api` systemd → `/usr/bin/node dist/index.mjs` on **:3000** | `smt-verification` systemd, **:4000** |
| Frontend | `smtverify-frontend` = **Vite dev** on **:5173**, proxies `/api` → :3000 | built `dist/`, served by the same service |
| DB | Postgres `smtverification` | Postgres `smtverification` |
| Logs | pino → stdout **and** rotating `logs/app.log` | same |

File logging (`lib/logFile.ts`, 2026-10-17): size-rotated `app.log` → `.1` → `.2`, 10 MB × 5 files by
default, `LOG_DIR` overrides `<cwd>/../../logs`. A filesystem error is reported once and the sink
becomes a no-op — it never throws into a request.

**Dev gotcha that has cost real time:** the API runs a **prebuilt** `dist/index.mjs` and `systemctl restart`
does *not* rebuild it. Server-side source edits are invisible until
`pnpm --filter @workspace/api-server run build && systemctl restart smtverify-api`. Vite serves frontend source
live, so client edits only need a browser reload. Never conclude "the fix doesn't work" from the dev server
before rebuilding.

## 2. Auth ✅

- Login `POST /api/auth/login` `{username, password, role}` → JWT in the **`smt_token`** cookie
  (`smt_refresh` for refresh). `getAuthActorFromCookie` (`routes/auth.ts:183`) → `verifyAccessToken`
  (`lib/authTokens.ts:72`), which requires a string `userId`, non-empty `username` and `jti`, and one of
  operator/qa/supervisor/admin/storekeeper.
- **`getJwtSecret()` throws if `JWT_SECRET` < 32 chars** (`lib/authTokens.ts:25`) — a short secret makes every
  request 401. This silently breaks hand-signed test tokens.
- Every mutating request needs `X-Requested-With: XMLHttpRequest` (`middleware/csrf.ts`), else 403
  `csrf_header_missing`.
- Roles: `requireRole(...)` (`middleware/auth.ts:93`). `requireLegacySessionOwnership`
  (`routes/sessions.ts:34`) lets qa/supervisor/admin through and otherwise requires an accepted
  `changeover_operators` row — which is why tests use a QA token.
- `must_change_password` → every protected route answers **423** until rotated (exempt:
  `/auth/change-password`, `/auth/logout`).

## 3. Changeover state machine ✅

The backbone. `sessions.status`; the only legal values are listed at `routes/sessions.ts:1485`.

```
                  POST /api/sessions
                          │
                          ▼
                      ┌────────┐   all distinct BOM feeders scanned   ┌────────────┐
                      │ active │ ───────────────────────────────────▶│ pending_qa │
                      └────────┘   (auto, sessions.ts:1832)          └────────────┘
                          │           or POST /sessions/:id/submit-qa        │
                          │                                                  │ POST .../lock (QA opens it)
                          │                                                  ▼
                          │                                           ┌─────────────┐
                          │                                           │ qa_in_review│
                          │                                           └─────────────┘
                          │                                                  │ POST .../unlock (back to pending_qa)
                          │                                                  │ POST .../manual-confirm
                          │                                                  ▼
                          │                                            ┌─────────────┐
                          │                                            │ qa_confirmed│
                          │                                            └─────────────┘
                          │                                                  │  unlocks the Splicing tab
                          │                                                  │  (client: qa_confirmed || active_splicing)
                          │                                                  ▼
                          │  POST /sessions/:id/splices ─────────────▶ ┌────────────────┐
                          │  (first splice sets active_splicing)       │ active_splicing│
                          │                                            └────────────────┘
                          │                                                  │ POST /sessions/:id/submit-splicing-qa
                          │                                                  ▼
                          │                                          ┌────────────────────┐
                          │                                          │ splicing_pending_qa│
                          │                                          └────────────────────┘
                          └────────── PATCH /sessions/:id {status} ──▶ completed | cancelled | incomplete
```

Key consequences:

- **`pending_qa` is the loading→QA handoff.** The server sets it automatically once
  `count(distinct scanned feeders) >= count(distinct BOM feeders)`, both filtered to live rows
  (`sessions.ts:1810-1846`, repeated after-save at ~2140). A **failed** scan never counts; only `status='ok'`.
- **Single active changeover is PER LOGIN.** `findBlockingSession(actor.id)` blocks a new session while the
  caller owns one in `active` → `active_splicing`. **The unlock point is `splicing_pending_qa`** — submitting
  splicing to QA frees that login to start the next changeover while QA reviews.
- `qa_confirmed` / `active_splicing` / `splicing_pending_qa` all count as "loading complete" for the client's
  progress, so the splicing tab never re-disables mid-work.

## 4. Session creation ✅

`NewSession.tsx` → `POST /api/sessions`. Three shapes, discriminated by `bomId` and
`bomVerificationSkipped`:

| Mode | `bomId` | Behaviour |
|---|---|---|
| BOM verification | real id | Full MPN validation against the BOM |
| **Free Scan** | `0` → stored `NULL` | No BOM; every scan captured unvalidated (`isFreeScan = !!session && !bomId`) |
| **Trial Session** | real id + `bomVerificationSkipped` | Feeder must exist in the BOM, **any MPN accepted** (`sessions.ts:1955`). Supervisor-only |

- `verificationMode` is chosen here: `AUTO` or `AUTO_LEGACY` (`sessions.ts:1013`). `MANUAL` was removed from
  the UI; the code still accepts it in places.
- Refused if the BOM is not `active` (locked/held → 409), or if the caller already owns a blocking session
  (409 with `blockingSession`).
- Server resolves and stores `users.name` as `operator_name` (does not trust the body).

## 5. Loading verification ✅

Client state machine in `feeder/pages/ActiveSession.tsx`; `scanStep` ∈ `feeder` → `spool` (MPN) → `lot`.

**`AUTO`** — operator scans the **feeder barcode**, then the MPN, then lot. Auto-submit.
Client candidates: `buildCandidates(bomItem)` — mpn1..8 + the internal part number and its tokens
(`utils/mpnUtils.ts`).

**`AUTO_LEGACY`** — the operator **never scans a feeder**. An effect (`ActiveSession.tsx:494-505`) auto-locks
the next un-verified feeder and jumps straight to the MPN step. After a successful scan the flow resets to
`scanStep="feeder"` with an empty `pendingFeeder`, and the effect re-fires for the next one.

Two things here have already caused a shipped failure — do not regress them:

1. **Serial order.** The lock order IS the order of `verificationBomEntries`, built by grouping
   `bomDetail.items`. It is sorted client-side by `compareBomOrder` (`utils/bomOrder.ts`) and comes from the
   server already ordered by `GET /api/bom/:id` (`bom.ts:320-325`): numeric `sr_no`, then a numeric-aware
   `feeder_number` fallback for unsequenced BOMs, then id.
2. **Never lock a feeder the BOM lacks.** The verification store's `bomEntries` *starts* as the bundled sample
   BOM (`store/useVerificationStore.ts:191`), and the auto-lock effect runs before the effect that replaces it
   with the real BOM. Locking a sample feeder stranded the changeover permanently. `pickNextLegacyFeeder()`
   therefore only accepts a feeder present in the loaded BOM.

Server side (`POST /api/sessions/:id/scans`, `sessions.ts:1790`):
- `verifyMPN(scanned, row)` compares against `internal_part_number` (whole value **and** whitespace/slash
  tokens) then mpn1..8, exact match after normalisation (`N/A`, `NA`, `-`, `NONE` all normalise to empty).
- **Every row sharing the feeder number is checked** when the request names no `selectedItemId`; an explicit
  `selectedItemId` (the AUTO alternate picker) restricts validation to that row. The matched row is what gets
  recorded, so an accepted alternate is not attributed to the primary row.
- Duplicate feeder scan → 400 `isDuplicate`; a unique violation is absorbed as an idempotent retry.
- Rate limited: `scanLimiter`, 60/min/IP.

**Traceability gap (known, unfixed):** AUTO_LEGACY scans are stored with `verification_mode='AUTO'` — the
client hardcodes it (`ActiveSession.tsx:1266`) and the server collapses anything non-MANUAL to `AUTO`
(`sessions.ts:1833`). Only the session row distinguishes the modes.

## 6. QA confirmation of loading ⚠️

`/feeder/qa-queue` → `routes/verification.ts`:

| Route | Effect |
|---|---|
| `GET /verification/qa-queue` | the queue (lists `pending_qa` / `qa_in_review` / `qa_confirmed`) |
| `POST /verification/qa-queue/:id/lock` | **`pending_qa` → `qa_in_review`** — QA takes the session |
| `POST /verification/qa-queue/:id/unlock` | **`qa_in_review` → `pending_qa`** — returns it (other statuses pass through unchanged) |
| `POST /verification/qa-queue/:id/manual-confirm` | → `qa_confirmed`, stamps `qaName` |
| `POST /verification/qa-queue/:id/rescan` | QA-ordered re-scan |
| `POST /verification/qa-queue/:id/complete` | → `completed` |
| `POST /verification/qa-queue/:id/discrepancy` | QA rejection path |
| `POST /verification/sessions/:id/mark-incomplete` | → `incomplete` |

So **`qa_in_review` is not a dead status**: it is the "QA has this session open" lock (`verification.ts:1661`,
`:1704`; reverted at `:1753`, `:1775`). It matters for the operator's client, which polls on
`qa_in_review` too.

The client **polls** `GET /sessions/:id` every 5s while `pending_qa` / `qa_in_review` / `splicing_pending_qa`
(incl. background tabs), which is how the operator's screen reacts to QA without a reload.

## 7. Splicing and splicing QA ⚠️

Unlocked at `qa_confirmed`. `POST /sessions/:id/splices` records a splice and flips `active_splicing` on the
first one. New-spool lot code is optional (skipping records `NEW_SPOOL_LOT_CODE_MISSING` as a warning).
200% QA: `POST /verification/splices/:spliceId/approve` · `/reject`,
`GET /verification/sessions/:id/pending-splices`. `POST /sessions/:id/submit-splicing-qa` →
`splicing_pending_qa` + `splicing_submitted_at`, which starts the 2h display-only countdown.

## 8. Closure ⚠️

Operator closes with production quantity + cycle time (client closure dialog). `PATCH /sessions/:id` accepts
`status` (validated against the lifecycle list), `totalProductionQuantity`, `currentCycleTime`; the server
derives `total_output_units = qty × bom.cavity_count`.

## 9. Handover ✅

Operator-to-operator shift handover, not a QA step. Ownership lives in `changeover_operators`, not on the
session row.

**Initiate** — `POST /api/sessions/:id/handover` (`sessions.ts:1117`). The actor must be an owner with an
`accepted` row, or qa/supervisor/admin. Refused only for `completed`/`cancelled` — **any other status is
allowed**, including `qa_confirmed` and `active_splicing`. Upserts the incoming operator's row as
`role='handover', status='pending', fromOperatorId=actor.id` (+ notes); an optional supervisor recipient is
inserted directly as `accepted` (supervisors bypass ownership filters anyway). Audits `handover_added` and
pushes a notification targeted at the recipient.

**Discover** — the incoming operator's **dashboard** polls `GET /verification/handover/pending` every **30 s**
and renders accept/reject (`pages/dashboard.tsx:268`, `:284`, `:299`). There is no indicator on the session page
itself.

**Accept** — `POST /verification/handover/:id/accept`. Looks up the caller's `pending` row for that session; that
lookup **is** the authorization check. Flips it to `accepted` + `acceptedAt` and audits `handover_accepted`.
No status guard, so it works mid-splicing.

**Reject** — `POST /verification/handover/:id/reject` marks the caller's row `rejected`. The sender keeps their
own `accepted` row, so the session simply stays with them — no session state to revert.

Other endpoints: `GET /verification/handover/operators` (the picker list), `GET /verification/handover/:id`.

### Gaps found while tracing this workflow

1. ~~**`sessions.operator_name` is never updated on handover.**~~ **FIXED.** Accepting now sets
   `operator_name` to the accepting operator in the same transaction, so the report's Operator field follows the
   handover. (Reject leaves it alone — the session stays with the original operator.) Covered by assertions in
   `handover-accept.test.ts`, confirmed to fail pre-fix.
2. ~~**Nothing is paused.**~~ **Copy corrected.** The modal claimed the session would be paused; no status is
   set on the initiate path. The text now describes what actually happens: the incoming operator takes over on
   accept, and until then the sender stays the operator of record and the session keeps running. *Implementing*
   a real pause would be a feature, not a fix — it needs a status the whole state machine understands.
3. ~~**The single-active-changeover guard is not handover-aware.**~~ **FIXED.** `ownedSessionIds` now excludes a
   session whose handover this actor initiated and the recipient **accepted** (a `NOT EXISTS` on the recipient's
   accepted row). The actor keeps their own `accepted` row, so they can still open the handed-over session
   read-only — only the *blocking* rule lets go. A **pending** or rejected handover changes nothing: the
   exclusion keys on the recipient's row reaching `accepted`, which is exactly the moment ownership transfers.

## 10. Cross-cutting ⚠️

- **Audit chain.** `audit_logs` is an append-only HMAC chain keyed by `AUDIT_HMAC_SECRET`. **Never delete
  rows** — that breaks chain verification (`GET /audit/integrity`). Rotating the secret has the same effect.
- **Notifications.** Server `pushNotification` swallows insert errors, so silent loss is usually schema drift,
  not wiring — check `information_schema` first.
- **Reports.** `GET /sessions/:id/report` (+ `/pdf`, `/xlsx`), `/summary`, `/splice-state`. Report
  STATUS/MATCHED AS are synthesised on read from audit rows, not stored columns.
- **Numeric path ids.** `bom.ts` and `sessions.ts` reject a non-numeric `:bomId` / `:itemId` /
  `:sessionId` with **400** in `router.param()` — one guard per parameter, so every route carrying it
  is covered, including ones added later. A valid-but-absent id still reaches the handler and **404**s.
- **License / activation.** Two layers, and they answer different questions (2026-10-16/17):
  * **Client** — `src/activation/*`: ECDSA P-256 verification against `publicKey.ts`. The private key
    exists only on the developer's machine (`tools/keygen/keygen.js`), so the app can verify but never
    sign. The record in localStorage is either a **trial marker** (expiry-only, explicitly not a
    signed credential) or an **activation key** re-verified on every load. `installId` is a real
    per-install UUID, not `getMachineId()`. Expiry is local end-of-day.
  * **Server** — `middleware/activationGate.ts`, mounted in `app.ts` **after** `deviceGuard`. Reads
    `x-install-id` (sent by the client's global fetch interceptor). **ENROLLMENT** while no
    `activation_enrollments` row has a `key_id`: any install is recorded, with a server-anchored
    `trial_started_at`. **ENFORCING** once any row does: the install must be licensed and not past
    `valid_to`, else 403. A lookup error is not a refusal — `42P01` allows, other errors serve the
    last-known verdict, only a definite past-due row 403s. `/admin` and `/auth` are exempt so the
    recovery path works while locked.
  * The server gate does not detect a patched UI; the client gate does not survive a wiped
    localStorage. Neither replaces the other.

### 10a. Security request paths (traced by active testing, 2026-09-27)

Traced by running the app, not by reading it — see `decision.md`, "Active
exploitation testing". Facts below are what the code was observed to do.

- **Auth / session.** `smt_token` (access JWT, 30 min) + `smt_refresh` (opaque, 7 d, SHA-256-hashed in
  `refresh_tokens`). Both `HttpOnly` + `SameSite=Strict`, with `Secure` set **only when
  `NODE_ENV=production` and the host is not localhost/127.0.0.1** (`routes/auth.ts:67` `isProd()`), unless
  `COOKIE_SECURE=false` opts a plain-HTTP LAN install out. The access token is **not IP-bound** — a captured
  cookie works from any address. `jwt.verify` rejects `alg:none`, wrong-signature and expired tokens (all 401).
- **Lockout and rate limiting are two different mechanisms.** Per-username lockout lives in
  `lib/lockoutStore.ts` — an **in-memory `Map`, so it clears on restart**: `user-login` 5/15 min keyed on
  **username alone** (not IP, so changing IP does not clear it), `admin-login` 3/15 min keyed `ip:username`,
  `password-change` 3/h. The `user-login` threshold is admin-settable via
  `security_settings.failedAttemptThreshold` (default 5). Separately, `express-rate-limit` buckets sit in
  `app.ts:54-67`: `login` 20/15 min per IP, `override` 15/15 min, `scan` 60/min, `api` 200/min. Both
  mechanisms refuse with **429**.
- **Device guard** (`middleware/deviceGuard.ts`) runs after `requireXmlHttpRequest` → per-route limiter →
  `apiLimiter`, and decides allow/deny from **`req.ip`**. Loopback is always allowed; an empty allow-list
  passes with a bootstrap warning; an unreadable allow-list fails **closed** as 503. `req.ip` comes from
  `X-Forwarded-For` **only when `TRUST_PROXY` is set** (`app.ts:33`) — so setting it with no proxy in front
  makes the allow-list forgeable. `lib/validateEnv.ts:19` refuses startup for the
  `TRUST_PROXY` + `COOKIE_SECURE=false` **combination**, not for either alone. **`activationGate` runs
  immediately after `deviceGuard`** (`app.ts:215`, `:266`): device identity first, then licensing.
- **Admin IP allow-list** (`requireAdminIp`) is a *separate* layer from the device guard and now uses
  the same `matchesIp` matcher (`lib/ipMatch.ts`), so a CIDR in `ADMIN_IP_ALLOWLIST` means the same
  thing to both. `setup.sh` writes the shop subnet alongside loopback; an **empty** list means ALLOW
  ALL, i.e. the layer is deleted, not opened.
- **Attachments (deviation copies).** There is **no multipart parser**. `POST /deviations/:id/attachments`
  takes a raw body (`express.raw`, 8 MB, type-gated to `image/*` | `application/pdf` |
  `application/octet-stream`), stores bytes as `bytea` in `deviation_attachments`, and
  `GET /deviations/:id/attachments/:attachmentId` echoes the uploader's Content-Type but serves with
  **`Content-Disposition: attachment`** and **`X-Content-Type-Options: nosniff`** (`deviations.ts:633`),
  so the payload is downloaded, never rendered in this origin. Images are re-encoded to WebP via `sharp`;
  the catch path deliberately tolerates sharp being unavailable, but **refuses an SVG it cannot re-encode
  with 415** (`isStoredInlineScriptRisk`) rather than storing a live document. `x-filename` is sanitised
  (`[^\w.\- ]` → `_`, 120 chars).

### 10b. How a report decides what the BOM was (traced 2026-09-28)

`GET /api/sessions/:id/report` (`sessions.ts:3269`) → `buildSessionReportPayload` (`:602`). Two
builders sit in that function, and only one is reachable:

1. `:603-741` — one SQL statement joining `changeover_sessions`, returning early at `:666` if it
   produced rows. **Unreachable for any modern session**: it reads `changeover_sessions`, a legacy
   table distinct from `sessions` (the table the app writes). It yields zero rows, so this half —
   including the `bi.feeder_number = fs.feeder_number` join at `:657` — never executes.
2. `:743+` — the live path. `sessionBomItems(session)` (`:587`) resolves the BOM, then `reportRows`
   is built either from that BOM (`:818+`, matching each item to a scan with `sameFeederNumber`) or,
   for a session with no BOM at all, from the scans themselves (`:778+`, free-scan mode).

`sessionBomItems` returns the session's `bom_snapshot` **only when `status === "completed"`**;
otherwise it reads the live, non-trashed `bom_items`. `missing` is then `bomItems` minus the
normalized feeder numbers of the `ok` scans. `GET /api/sessions/:id/summary` (`:3220`) shares
`sessionBomItems`, which is why the two agree.

The snapshot is written at close — `lib/bomSnapshot.ts`, called from the two `status: "completed"`
transitions (`sessions.ts:2187`, `verification.ts:2268`). Freezing at creation instead is what made
a running changeover's report ignore mid-session feeder corrections; see `decision.md`.

### 10c. QA queue pagination with `autoSubmitted` (traced 2026-10-18)

`GET /api/verification/qa-queue?autoSubmitted=true` (`verification.ts:1185`). The flag is read
**before** the query. When set, the query fetches up to `MAX_UNFILTERED_QA_ROWS` (5000) with **no
offset**, the `autoSubmittedAt !== null` filter runs in memory, and the requested page is sliced from
that filtered set; `total` is the filtered length. When unset, the path is unchanged — SQL
`limit`/`offset` and a real `count`. The in-memory ceiling is deliberate; rows past it would silently
go missing.

### 10d. Daily audit-log archive (traced 2026-10-18)

`admin-background-jobs.ts` calls `runAuditArchive()` at boot and hourly. It lists every distinct
`to_char(created_at,'YYYY-MM-DD')` in `audit_logs` from the last 90 days that ended before
`date_trunc('day', now())`, then `archiveAuditLogsForDay(day)` writes
`{archiveRoot}/YYYY/MM/audit/audit-YYYY-MM-DD.csv` (UTF-8 BOM, `\r\n`, `chain_hash` included).

- **Root:** `getEffectiveArchiveRoot()` — the admin Report Output setting, else `REPORT_ARCHIVE_ROOT`.
  With neither set it falls back to `<deploy root>/report-archive`, which works on a dev checkout and
  fails loudly (one error log) on a locked client install. Client root is `/srv/smt-reports`, the only
  archive path the unit grants via `ReadWritePaths`.
- **Idempotent:** an existing file is never rewritten, so the hourly tick is also the catch-up path
  after downtime. A day with no rows writes nothing.
- **Day boundary is the DB clock.** `created_at` is `timestamp` filled by `defaultNow()` (Postgres
  local wall-clock); the range is sliced with `${day}::date` in SQL, never a JS Date, so no UTC offset
  skew.
- **CSV hygiene:** fields containing `,`/`"`/newline are quoted with `""`; a leading `= + - @` is
  prefixed with `'` so Excel treats it as data. Write-then-rename, so a partial file never passes the
  exists-check.

### 10e. Admin Performance page daily rollups (traced 2026-10-18)

`GET /api/admin/metrics/daily?days=N` (`admin.ts`, admin cookie + IP guard, `N` clamped 1–90) returns
one zero-filled row per day, oldest → newest. `use-admin-data.ts` fetches 90 days once with the other
admin slices (error → `[]`, never blanks the page); `pages/Performance.tsx` slices client-side for the
7/30/90 toggle and always compares the last 7 full days against the 7 before, from the full series.

One SQL statement: `generate_series` day spine LEFT JOINed to five rollups, each grouped by
`created_at::date` (DB clock — never a JS Date):

| Field | Source |
|---|---|
| `loginSuccesses` / `loginFailures` | `login_events.result`, `count(*) FILTER` |
| `scanEvents` | `scan_records.scanned_at` (`feeder_scans` exists but is unused) |
| `exportEvents` | `audit_logs` where `action = 'report_exported'` (written by `POST /reports/export`) |
| `errorCount` | `audit_logs.action ~*` the same failure regex the Activity Feed uses (`FAILURE_ACTION`) |
| `storageUsedBytes` | last `db_size_log.size_bytes` on or before that day (carried forward, so a day with no sample is not a fake drop) |

Because the spine is zero-filled, `MiniChart` (needs ≥2 points) always has a full series. This
replaced the localStorage `adm_daily_metrics` sample data; `recordDailyMetric` and the page's
"sample data" banner are gone.

### 10f. Idle session timeout (traced 2026-10-19)

`security_settings.session_timeout_{end,store,admin}_device_sec` is the idle window. It is served to
the client, not just used for the token TTL:

| Surface | Value comes from | Enforced by |
|---|---|---|
| operator / qa / supervisor / storekeeper | `/auth/login`, `/auth/me`, `/auth/refresh` → `idleTimeoutSec` (`sessionTtlForDevice(req.deviceType)`, default `getAccessTtlSec()` on loopback) | `AuthProvider` → `lib/idle-timeout.ts` |
| admin portal | `/admin/auth/login`, `/admin/auth/me` → `idleTimeoutSec` (`sessionTimeoutAdminDeviceSec`) | `AdminGate` → `lib/idle-timeout.ts` |

`useIdleTimeout` listens for `pointerdown/keydown/mousemove/wheel/touchstart/scroll` (capture,
passive) and checks every 15 s. On expiry it fires the caller's `onIdle`:

- regular users: `keepalive` `POST /api/auth/logout` (revokes the refresh token), clears the query
  cache and auth hint, then `redirectToLoginSurface()`;
- admin: `POST /admin/auth/logout`, then the inline login screen.

`POST /auth/logout` and `POST /admin/auth/logout` are **not** behind their auth middleware. The idle
window equals the access-token TTL, so at expiry the access cookie is normally already dead; requiring
it left the refresh token alive in the browser. Both routes can only clear the caller's own
cookies/revoke the refresh token they already present, and the global CSRF header check still applies.

`visibilitychange` checks before resetting the clock, so a laptop waking from sleep expires instead of
starting a fresh window. Background tabs throttle the 15 s interval to ~1/min, still inside the 60 s
minimum setting.

## 11. Where each flow lives

| Flow | Client | Server |
|---|---|---|
| Session create / lifecycle | `feeder/pages/NewSession.tsx`, `ActiveSession.tsx` | `routes/sessions.ts` |
| Loading scan (AUTO/LEGACY) | `ActiveSession.tsx`, `utils/mpnUtils.ts`, `utils/bomOrder.ts` | `routes/sessions.ts:1790+` |
| Legacy standalone verification page | `feeder/pages/Verification.tsx` | `routes/verification.ts:472+`, `services/scan-validation-pipeline.ts` |
| QA queue / confirmation | `feeder/pages/QaQueue*.tsx` | `routes/verification.ts:1091+` |
| Splicing | `feeder/pages/Splicing.tsx` | `routes/sessions.ts:2178+`, `:2386+` |
| BOM CRUD / revisions | `pages/Bom*.tsx` | `routes/bom.ts`, `routes/bom-comprehensive.ts` |
| Component deviations (raise → decide → report) | `feeder/DeviationModal.tsx`, `feeder/pages/Deviations.tsx` | `routes/deviations.ts`, report section in `routes/sessions.ts` |
| Reports | `pages/Reports*.tsx` | `routes/reports.ts`, `services/report-service.ts` |
| Auth / session / lockout | `pages/Login.tsx`, auth-context | `routes/auth.ts` (`:67` flags, `:201` login, `:522` verify-override), `lib/lockoutStore.ts`, `app.ts:54-67` |
| Device allow-list | – (server-side gate) | `middleware/deviceGuard.ts`, `lib/ipMatch.ts`, `lib/deviceStore.ts` |
| Attachment upload / serve | `feeder/DeviationModal.tsx` | `routes/deviations.ts:298-430` |
| License / activation | `activation/*`, `licensing/*` (guard, overlay, use-license) | `middleware/activationGate.ts`, `activation_enrollments`; key issued by `tools/keygen/keygen.js` off-repo |
| Application log file | – (server-side) | `lib/logFile.ts`, `lib/logger.ts` |

## 12. Prefix-tolerant scan matching, and BOM import / re-import ✅ (traced 2026-10-12)

### Scan matching

`lib/scanMatch.ts` is the single comparison every scan site now routes through.

- `matchesBomValue(scanned, bomValue)` → `ScanMatch | null`. Normalizes both sides (uppercase; drops
  whitespace, C0/C1 controls, DEL and the zero-width characters barcode decoders emit), compares for
  equality, and only on a miss tries removing **one** entry from `SCAN_PREFIXES` (default
  `["30P", "P"]`, longest first) and **one** from `SCAN_SUFFIXES` (default empty). Never `includes`,
  never fuzzy, never an arbitrary run of characters.
- `matchScanToBom(scanned, bomValues[])` → first hit for one BOM row, with an **exact match anywhere
  in the row beating any stripped one**.
- `bomScanValues(item)` builds a row's candidate list: the internal part number, **each of its
  whitespace-separated tokens normalized individually**, then `mpn1..mpn8`. The per-token step is
  load-bearing — see `decision.md`.

Call sites, each now one call:

| Path | Site |
|---|---|
| Legacy standalone scan | `services/scan-validation-pipeline.ts` — Stage 4 internal PN; Stages 5-7 driven by the `MPN_STAGES` table (mpn1 = `pass`, mpn2..8 = `alternate_pass`) |
| Entity verify | `routes/verification.ts` (~`:937`) — mpn1..8 first, then internal tokens |
| QA verify | `routes/verification.ts` (~`:2156`) — mpn1 → `pass`, mpn2..8 → `alternate_accepted`, then component alternates |
| Report + splice | `routes/sessions.ts` — `verifyMPN`, `verifySpliceMpn`, the shared `MPN_COLUMNS` table, and the report's inline block |
| Component service | `services/validation-service.ts` (~`:127`) |
| Client mirrors | `feeder-scanner/src/utils/scanMatch.ts` (a deliberate copy of the server file), used by `utils/mpnUtils.ts`, `data/bom.ts`, `Splicing.tsx findMatch`, `ActiveSession.tsx mirrorVerificationResult` |

Precedence between MPN and internal-PN, and the internal-PN tokenizer, were **not** unified — see
`decision.md`. When a match needed a prefix stripped the pipeline records it in its message as
`30P + CQ05S8F5600T5E`; `feeder_scans` has no column for it.

### BOM import and re-import

Both routes share `readItemsFromRequest` and `sheetRowsToItems` (`routes/bom.ts`).

`POST /api/bom/:bomId/import` and `POST /api/bom/:bomId/reimport` accept **four** body shapes: a bare
array (the wizard's — preview-only, since an array cannot carry a second field), `{ items: [...] }`,
`{ csv: "..." }`, and `{ fileName, fileBase64 }` (.xlsx via ExcelJS). `.xls` is refused with an
explanatory message — ExcelJS cannot read the legacy binary format.

`sheetRowsToItems` → `findHeaderRow` (first of the first 20 rows naming a **Feeder Number** column,
the anchor that skips a customer title block) → `buildHeaderIndex` against `HEADER_ALIASES` → each row
mapped field by field, skipping blank rows, repeated header rows, and rows that repeat the header.
Failures come back as `error` strings rather than exceptions: *empty file*, *no recognisable header
row*, *header but no data rows*.

Rows **after the last row carrying a feeder number** are dropped and returned as `ignoredTrailing`
(`bom.ts:385-389`). **Both** import and re-import now return that list in the response
(`bom.ts:1251`, `:1608`) — before 2026-10-17 the ordinary import discarded them silently.

`assignSrNo` then fills every Sr No: blanks generated by position in file order skipping numbers the
file already uses, duplicates reported, and `renumberSrNo: true` numbering everything 1..N.

`reimport` additionally:

1. maps and validates **every** row first (`toBomItemValues`) — one bad row fails the whole batch,
   deliberately the opposite of what `import` does (which skips the row and reports it);
2. reads the current live items (`liveBomItemsWhere`), diffs them (`lib/bomReimport.ts` —
   `diffBomItems` / `toDiffRow`, keyed by `normalizeFeederNumber` with Sr No as fallback), and
   reports orphaned feeder numbers gathered from `feeder_scans` + `scan_records` + `splice_records`;
3. **defaults to preview**: unless the body says `preview: false` it returns the diff and stops;
4. on commit, in one transaction — `DELETE` the live items, `INSERT` the new ones,
   `UPDATE boms SET updated_at = now(), revision_number = revision_number + 1` — then one
   `BOM_REIMPORTED` audit entry and one notification.

UI: `components/bom/BomReimportDialog.tsx`, opened from `bom-detail-v2.tsx` (edit mode) and from
`BomCard`'s actions via `bom-manager.tsx`. It only ever posts `preview: true` until the user confirms
through `PasswordConfirmModal`, because the route is behind `requireStepUp`.

### 10g. Signed file licence gate (traced 2026-10-20)

Every request through the Express app passes `licenceGate` (`middleware/licenceGate.ts`) after the
device guard and before `adminRouter`, the API routers and the static SPA:

1. Exempt: `/api/health`, `/api/healthz`, `/api/licence/status`, `/api/licence/device-id`,
   `/favicon.ico`, `/robots.txt`, OPTIONS. The match is exact; `/api/health/` and `/API/health`
   stay blocked (monitoring must use `/api/health` or `/api/healthz`).
2. `verifyLicence()` (`lib/licence/verify.ts`) reads `$LICENCE_FILE` or
   `/etc/smtverification/app.lic`, splits `payload.signature`, verifies the ECDSA P-256/SHA-256
   signature against the compiled-in public key **before parsing the payload**, then checks the
   payload shape, the clock-rollback anchor, the device fingerprint and the validity dates.
   - Fingerprint = `hostname | platform-arch | lowest non-virtual MAC | /etc/machine-id`
     (`/var/lib/dbus/machine-id` fallback). Adding machine-id on 2026-10-20 changed every
     fingerprint: licences issued before it must be re-issued.
   - Clock rollback: a monotonic high-water mark in `.last_verified` next to the licence (or
     `$LAST_SEEN_FILE`). A backward jump beyond 5 minutes returns `LICENCE_CLOCK_ROLLBACK`; the
     anchor is never lowered, so a small-step backward ratchet does not work. First run with no
     anchor is allowed; the anchor is written after each successful check.
   - The client unit runs under `ProtectSystem=strict`. `/etc/smtverification` (the anchor) and the
     app's report-archive dirs are in the unit's `ReadWritePaths`; without that the anchor write
     fails silently and the audit archive gets `EACCES`. The v2.9.0 deploy added a drop-in
     `10-licence-runtime.conf`; `setup.sh` lists the paths for fresh installs.
3. Invalid + `/api/*` → 403 `{ error: "licence_required", reason, message }`.
   Invalid + UI → 403 self-contained HTML (`middleware/licenceErrorPage.ts`) with the reason, the
   contact email and the full device ID. Valid → `next()`.
4. The verdict is cached for 60 s; a cache timestamp in the future (clock moved back) is not
   trusted, so the verifier re-runs and the anchor check applies.
5. While locked, `/api/health` and `/api/healthz` return only `{ status: "locked", reason }`; the
   full DB/cache stats are returned only with a valid licence.

The SPA reads `/api/licence/status` (public, limited to `valid`, `daysRemaining`, `validUntil`) via
`license-context.tsx`; `ExpiringBanner` warns at ≤30 days (red at ≤7) and `LicenseBadge` shows the
state. The admin License page reads `/api/admin/licence/status` (admin auth) for the client, dates,
key reference and days remaining, and `/api/licence/device-id` for the copy button. It has no
activation or edit controls.

Issuing: run `node scripts/generate-licence-key.mjs` once on the vendor machine (private key at
`~/.smtverification/signing.key`, public key pasted into the code), then
`node scripts/issue-licence.mjs --client … --contact … --device-fingerprint … --months 6`
(`--days 2` for a short test, or `--from 2026-10-18 --until 2026-10-19` for an explicit
local-date window; a bare `--until` date is the end of that local day). The client installs the
file at `/etc/smtverification/app.lic` as `440 root:smt-app` in a `750` directory, creates the
anchor `.last_verified` as `664 root:smt-app`, and restarts. The old `activation_enrollments`
table and `tools/keygen` remain as history; the server no longer reads either.

## 13. Not yet traced (extend this file, don't guess)

- QA-queue internals: rescan, discrepancy, complete-time checks.
- Splicing QA approval/rejection logic and the live per-splice state.
- Closure edge cases.
- Reports, dashboards, analytics, admin portal, document control, trash/soft-delete. **The report's
  BOM-resolution half is now traced** — see §10b — but the PDF/XLSX rendering, the dashboards and the
  rest of the report body are still route-mapped only.
- Offline/connection-loss behaviour in the scanner client.
- The deviation workflow end to end: raise from the scan-mismatch and splicing screens, the QA decision with
  its write-up and attachments, and the report section. Mapped by route only — see §11. **The attachment
  half is now traced** (upload constraints, storage, serving) — see §10a — but the raise → decide → report
  path itself is still route-mapped only.
