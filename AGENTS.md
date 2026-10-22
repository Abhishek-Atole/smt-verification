# AGENTS.md — SMTVerification

## Package manager (strict)
- `pnpm` only — root `preinstall` exits 1 on npm/yarn. `pnpm@10.33.0`, Node `>=20` (`.nvmrc`: 20).
- Install: `pnpm install --frozen-lockfile`. Never touch `pnpm-workspace.yaml` `minimumReleaseAge: 1440` or the esbuild/rollup/tailwind-oxide overrides.
- Workspace members: `artifacts/*`, `lib/*`, `scripts` (`lib/integrations/*` is declared but does not exist).
- The frontend package is named **`infizent-technology-suite`**, not `@workspace/*`. `--filter infizent-technology-suite` works; `--filter @workspace/feeder-scanner` does not.

## Commands
- **Verify everything CI runs, one command:** `pnpm verify` (`scripts/verify.sh`). It creates and drops a throwaway DB, then does typecheck → api-server unit → integration → frontend. Requires a filled `.env` + `psql`. It overrides `DATABASE_URL` for every write, so `seed:users` cannot touch your dev DB.
- `pnpm run typecheck` — `tsc --build` on `lib/db`, `lib/api-client-react`, `lib/api-zod` (project refs) + per-artifact `tsc --noEmit`. Fast; run it before/after any edit.
- Build server: `pnpm run build:server` → esbuild bundle `artifacts/api-server/dist/index.mjs`. Build UI: `pnpm run build:renderer` → `artifacts/feeder-scanner/dist/public` (`BUILD_TARGET=electron` puts it in `dist/` instead).
- `pnpm run start:server` runs the **prebuilt** `dist/index.mjs` — server-side source edits are invisible until you rebuild.
- Dev API: `pnpm --filter @workspace/api-server run dev` (builds, then loads repo-root `.env` via `DOTENV_CONFIG_PATH=../../.env`). Dev UI: `pnpm --filter infizent-technology-suite run dev` (Vite port from `PORT`, default 5173; proxies `/api` to `API_TARGET` → `VITE_API_URL` → `http://localhost:3000`).
- `pnpm run smoke` / `node scripts/smoke-endpoints.mjs` — endpoint smoke (see Tests).
- No root lint script. Per-package `eslint.config.mjs` exists but is not wired into build/typecheck.

## Env (never commit `.env`; never print its contents)
- Copy `.env.example` → `.env` at repo root.
- Hard-required at boot: `DATABASE_URL`, `JWT_SECRET`, `ALLOWED_ORIGINS` (`src/lib/validateEnv.ts` → `process.exit(1)`) and `PORT` (`src/index.ts`). `HOST` defaults to `::` (dual-stack).
- `JWT_SECRET` must be **≥32 chars** — `getJwtSecret()` throws otherwise and every request 401s.
- `AUDIT_HMAC_SECRET` and `QR_SIGNING_KEY` are required lazily (audit write / QR signing) and are **not** in the boot-time required list — a missing value surfaces as a runtime throw, not a startup error.
- Startup gate (intentional): `TRUST_PROXY` active (set, not `false`/`0`) **and** `COOKIE_SECURE=false` → refuses to start. Direct LAN: leave `TRUST_PROXY` unset. Behind a real proxy: set `COOKIE_SECURE=true`. `TRUST_PROXY` alone only logs a warning.
- `prisma/` + `prisma.config.ts` are an empty stub. Ignore them.

## Runtime gates that bite first
- **Licence gate** (`src/middleware/licenceGate.ts`): the app is fail-closed without a valid ECDSA-signed, device-bound `.lic`. Everything (SPA included) 403s `licence_required`; only `/api/health`, `/api/healthz`, `/api/licence/device-id`, `/api/licence/status`, OPTIONS and static niceties are exempt. File: `$LICENCE_FILE` or `/etc/smtverification/app.lic`. Dev machine: `node scripts/generate-licence-key.mjs` (key in `~/.smtverification/signing.key`; paste the public key into `src/lib/licence/public-key.ts`), then `node scripts/issue-licence.mjs --client X --contact Y --device-fingerprint <64 hex from /api/licence/device-id> --months 6 --out <path>`. Tests mock the verifier (`src/__tests__/setup-licence.ts`), so suites are unaffected.
- **Schema guard** (`src/lib/schemaGuard.ts`): the server refuses to boot if `REQUIRED_COLUMNS` are absent (exits 1 naming the migration to run). `src/index.ts` also fails boot when the DB is unreachable.
- `VITE_LICENSE_HMAC_KEY` is **dead** — the old HMAC licence scheme was replaced by the signed file. It appears only in old `update-client-v*.sh` scripts; nothing in the source reads it.

## Architecture
- `artifacts/api-server` (Express 5; `src/index.ts` → `src/app.ts`): serves the API **and** the built SPA same-origin (`SERVE_STATIC`, `STATIC_ROOT` default `../../feeder-scanner/dist/public`). SPA fallback is a regex (`/^\/(?!api(\/|$)).*/`) — Express 5 rejects bare `'*'`; do not reintroduce it.
- `artifacts/feeder-scanner` (React 19.1.0 pinned via the catalog, Vite 7, Tailwind 4): talks to the API through `lib/api-client-react` (`customFetch`, `credentials: "include"`, base URL set in `src/main.tsx` via `setBaseUrl`).
- `lib/db` (`@workspace/db`, Drizzle + pg): schema source of truth is `lib/db/src/schema/index.ts`.
- `lib/api-spec/openapi.yaml` → orval codegen → `lib/api-client-react/src/generated` + `lib/api-zod/src/generated` (never hand-edit `generated/`; run `pnpm --filter @workspace/api-spec run codegen`). **The spec covers only 14 paths out of ~248 routes** — the generated client is a small slice; most of the UI uses hand-written `src/lib/api.ts` helpers. Do not assume the generated client covers an endpoint.
- `lib/shared/stageOrder.ts` is the only shared helper (`SPI → Feeder → Reflow → AOI → Other`).
- `scripts/` (`@workspace/scripts`) holds `smoke-endpoints.mjs`, `test-full-system.sh`, `verify.sh`, `ci/*`, `issue-licence.mjs`, `package-release.sh`.

## API contract gotchas
- Every non-GET `/api/*` needs `X-Requested-With: XMLHttpRequest` → 403 `csrf_header_missing`, raised **before** the rate limiters and any DB work.
- Auth is cookie-only (`smt_token` / `smt_refresh`). The login response has **no** `.token` field.
- `/api` auth is **fail-closed by default** (`requireApiAuth`): a session is required unless the path is in the tiny public list (`/auth/login`, `/auth/refresh`, `/auth/logout`, `/health`, `/healthz`, `/ping`, `/timestamp`). `/api/admin` uses its own token scheme (`JWT_ADMIN_SECRET`, `ADMIN_PORTAL_PATH`) and is skipped.
- `must_change_password` users get **423** on every protected route (exceptions: `/auth/change-password`, `/auth/logout`). Sensitive BOM writes additionally need a step-up proof cookie (`smt_reauth`) → 403 `reauth_required`.
- Body limits: 10 kb global, 5 mb only on `/api/bom/:bomId/import`. Oversize/malformed bodies return 4xx from the error handler — do not "fix" that with a 500.
- Rate buckets are separate: login 20/15min per IP, `verify-password` shares it, `verify-override` and `scan` have their own, general API 200/min per IP. The smoke script paces at 400 ms for this reason.
- CORS: same-origin (`Origin == Host`) and boot-time local origins always pass; `ALLOWED_ORIGINS` only matters for dev (`:5173`) / external tooling. Rejections are an explicit 403 `cors_origin_rejected`, not a 500.
- `deviceGuard` runs after the rate limiters and before auth. Loopback is always trusted; an **empty** device list means bootstrap allow-all; an unreadable list fails closed with **503**; an unknown IP gets 403 `device_not_allowed`.

## DB workflow
Order matters (mirror `setup.sh` Phase 5):
1. `pnpm --filter @workspace/db run push` (needs `DATABASE_URL`).
2. Create the `UserRole` enum (`setup.sh`).
3. `psql $DATABASE_URL -f migrations/ops/0003_add_constraints_and_indexes.sql -f migrations/ops/0004_manage_analytics_views.sql -f scripts/add-indexes.sql`.
4. Run the `lib/db` bootstrap loop — copy the `for s in …; do npx --no-install tsx "src/$s.ts"; done` list verbatim from `setup.sh` (19 scripts). `scripts/package-release.sh` **aborts the release** if a shipped `lib/db/src/add-*.ts` or `create-*.ts` is missing from that loop, so add new migrations there too.
5. `pnpm --filter @workspace/api-server run seed:users` — uses `DATABASE_URL` **in preference to** `DATABASE_URL_TEST`, so override `DATABASE_URL` to keep seeding off the dev DB. Dev credentials default to `operator1/operator123`, `qa1/qa123`, `engineer1/engineer123`, `admin1/admin123`, `storekeeper1/storekeeper123` unless `SEED_*_PASSWORD` is set.
- `lib/db` SSL: `NODE_ENV=production` + `DB_SSL=false` throws (any host); production on a non-local host forces SSL with cert validation; dev defaults to no SSL unless `DB_SSL`/`sslmode` says otherwise.
- `setup-db.sh` at the repo root is stale sample SQL — do not use it for real setup.

## Tests
- Backend unit: `pnpm --filter @workspace/api-server run test` (vitest). App-level suites mock `@workspace/db`, so **no live DB is needed**; but each suite cold-imports the whole Express app in parallel, so `hookTimeout: 60_000` in `artifacts/api-server/vitest.config.ts` is load-bearing — do not lower it. It is not infinite either: on a loaded machine the 60 s hook can still trip (seen locally). Re-run before assuming a real failure.
- Backend integration: `pnpm --filter @workspace/api-server run test:integration` (`src/__tests__/integration`, 36 files). **Without `DATABASE_URL_TEST` the files skip silently** (21 of 36 skipped locally) and the run still exits green — always set it.
- `vitest.config.ts` forces `.ts` resolution before `.js` because stale git-tracked `src/**/*.js` shadows sit next to the sources (still tracked in `lib/db`, `lib/api-client-react`, `lib/api-zod`, `scripts`). Edit/test only `.ts`; don't delete the shadows without checking git.
- Frontend: `pnpm --filter infizent-technology-suite run test` (the script already sets `PORT=3000`; Vite only rejects an *invalid* `PORT`, it defaults to 5173).
- Smoke: `node scripts/smoke-endpoints.mjs` — non-mutating by design (mutations send `{}` and must 4xx). Env: `SMOKE_BASE_URL`, `SMOKE_USER`/`SMOKE_PASSWORD`/`SMOKE_ROLE`, `SMOKE_PACE_MS=400`. It skips `POST /api/auth/login` in the unauth pass to save the login bucket.
- Full audit: `BASE_URL=http://localhost:3000 bash scripts/test-full-system.sh` — needs the seeded `operator1/qa1/engineer1/admin1` and stress data; assumes cookie auth + `X-Requested-With` on every call.
- `scripts/ci/check-*.js|sh` are stubs that always exit 0 — not real gates.

## Code conventions
- Mark a deliberate shortcut or deferred upgrade with a **`ponytail:`** comment in this form: `ponytail: <the limit>, <when to upgrade>`. This repo's convention is `ponytail:`, **not** upstream Ponytail 5's `shortcut:` — keep the existing 7 markers in `artifacts/**/src` and `lib/` as they are, and write new ones the same way. `/ponytail-debt` harvests both.

## CI-enforced conventions (`.github/workflows/ci-cd.yml` will fail you)
- No `console.log` in `artifacts/**/src` or `lib/**` (excluding `__tests__` and `*.test.*`) — use the pino logger.
- No raw SQL string interpolation — the workflow greps `artifacts/api-server/src` and `lib/db/src` for `execute(`/`query(` called with a template literal that interpolates `${...}`. Use tagged templates.
- No hardcoded-secret patterns (`JWT_SECRET="…"`, `password="…"`, `DATABASE_URL=postgresql://…`).
- `.env.example` must contain every var in the workflow's `REQUIRED_VARS` list — add new env vars there.
- Frontend JS bundle budget: 4 MB (sum of `dist/public/assets/*.js`).
- A `phase/N` branch must ship `scripts/acceptance/phase-N.sh` or CI fails. Deploy is `workflow_dispatch`-only.

## Reference material (read before guessing)
- **Ponytail** is wired in as an OpenCode plugin (`opencode.json` → `plugins: ["@dietrichgebert/ponytail@5.3.2"]`). It injects the lazy-senior ruleset every turn and adds `/ponytail [lite|full|ultra|off]`, `/ponytail-review` (review the current change), `/ponytail-audit` (whole repo, ranked), `/ponytail-debt` (harvest the shortcut comments above). It is a **plugin, not an MCP server** — there is nothing under `mcp.servers` for it.
- `.dev-docs/flow.md` — as-built code flow traced against the running system (state machine, auth, licence gate, scan matching). Sections are marked ✅ (traced) or ⚠️ (mapped only); ✅ sections are the reliable ones.
- `.dev-docs/decision.md` — dated decision log with CLAIMED vs VERIFIED entries.
- `.cursor/rules/karpathy-guidelines.mdc` — repo-wide behavioural rules (surgical changes, no speculative scope).
- `README.md`'s file tree and its `QUICK_START.md` / `SECURITY.md` / `docs/INDEX.md` links are **stale** (those files do not exist). `setup.sh`, `update-client-v2.9.0.sh` and `.dev-docs/` are the real sources for setup and deploy.
