# AGENTS.md — SMTVerification

## Package manager (strict)
- `pnpm` only. Root `preinstall` exits 1 on npm/yarn. Use `pnpm@10.33.0`, Node `>=20` (`.nvmrc`: 20).
- Install: `pnpm install --frozen-lockfile`. Never edit `pnpm-workspace.yaml` `minimumReleaseAge: 1440` or esbuild/vite overrides.
- Workspace members: `artifacts/*`, `lib/*`, `lib/integrations/*`, `scripts`. Filter frontend by path (`./artifacts/feeder-scanner`), not by name — its package name is `infizent-technology-suite`, not `@workspace/*`.

## Commands
- Verify: `pnpm run typecheck` (runs `tsc --build` on `lib/db`, `lib/api-client-react`, `lib/api-zod` refs + `pnpm -r` typecheck on `artifacts/**` + `scripts`). Run before build; root `build` already does `typecheck && pnpm -r build`.
- Build server: `pnpm run build:server` (`artifacts/api-server`: `node ./build.mjs` → esbuild bundle `dist/index.mjs`). Run: `pnpm run start:server` (`node --enable-source-maps artifacts/api-server/dist/index.mjs`).
- Build UI: `pnpm run build:renderer`. Output is `artifacts/feeder-scanner/dist/public` (web) — this is what the API serves. `dist` root alone means an Electron build.
- Dev server: `pnpm --filter @workspace/api-server run dev` (builds then loads repo-root `.env` via `DOTENV_CONFIG_PATH=../../.env`). Frontend dev: `pnpm --filter ./artifacts/feeder-scanner run dev` (Vite port comes from `PORT`, default 5173, proxies `/api` to `API_TARGET`/`VITE_API_URL`/`http://localhost:3000`).
- No root lint script. Per-package eslint exists (`artifacts/*/eslint.config.mjs`) but is not wired into build/typecheck.

## Env (never commit `.env`)
- Copy `.env.example` → `.env` at repo root. Never read or print filled `.env`, `CREDENTIALS.txt`, or `BACKUP_DIR` contents.
- Server hard-requires `DATABASE_URL`, `JWT_SECRET`, `ALLOWED_ORIGINS`, `PORT` (`src/lib/validateEnv.ts`, `src/index.ts`; exits 1 if missing). `HOST` defaults to `::` (dual-stack).
- Startup gate (intentional): `TRUST_PROXY` set (anything except unset/`false`/`0`) + `COOKIE_SECURE=false` → server refuses to start. Direct-LAN: leave `TRUST_PROXY` unset. Behind a real proxy: set `COOKIE_SECURE=true`.
- `VITE_LICENSE_HMAC_KEY` must be in env **at frontend build time** (Vite bakes it in); `setup.sh` passes it explicitly. Rebuild UI if you rotate it.
- `prisma/` + `prisma.config.ts` are an empty stub. Ignore them.

## Architecture
- `artifacts/api-server` (Express 5, entry `src/index.ts` → `src/app.ts`): serves API **and** the built SPA same-origin (`SERVE_STATIC`, `STATIC_ROOT` default `../../feeder-scanner/dist/public`). SPA fallback is a regex (`/^\/(?!api(\/|$)).*/`) — Express 5 rejects bare `'*'`, do not reintroduce it.
- `artifacts/feeder-scanner` (React 19.1.0 pinned, Vite 7, Tailwind 4): talks to API via `lib/api-client-react` (`customFetch`, `baseUrl: /api`, `credentials: include`).
- `lib/db` (`@workspace/db`, Drizzle + pg): schema source of truth is `lib/db/src/schema/index.ts`. `lib/api-spec/openapi.yaml` → orval codegen → `lib/api-client-react/src/generated` + `lib/api-zod/src/generated` (never hand-edit `generated/`).
- `lib/shared/stageOrder.ts` is the only shared helper. `scripts/` (`@workspace/scripts`, `tsx`) holds `smoke-endpoints.mjs`, `test-full-system.sh`, `ci/*`, DB bootstrap SQL/TS.

## API contract gotchas
- Every non-GET `/api/*` requires `X-Requested-With: XMLHttpRequest` → 403 before rate-limit/DB work. Auth is cookies (`smt_token`/`smt_refresh`); login response has **no** `.token` field.
- Body limits: 10kb global, 5mb only on `/api/bom/:bomId/import`. Oversize/malformed bodies return 4xx from the error handler — do not "fix" by returning 500.
- Rate buckets are separate: login 20/15min per IP, scan and verify-override have own limiters, general API 200/min per IP. Smoke script paces at 400ms for this reason.
- CORS: same-origin (`Origin == Host`) and boot-time local origins always pass; `ALLOWED_ORIGINS` only matters for dev (`:5173`) / external tooling. Rejections are explicit 403 `cors_origin_rejected`, not 500.
- Devices: `deviceGuard` runs after limiters, before auth — unregistered devices never reach credential checks.

## DB workflow
- Order matters (see `setup.sh` Phase 5): `cd lib/db && pnpm push` (or `pnpm --filter @workspace/db run push`, needs `DATABASE_URL`) → create `UserRole` enum (`setup.sh`) → `psql $DATABASE_URL -f migrations/ops/*.sql -f scripts/add-indexes.sql` → `npx --no-install tsx src/create-reels-table.ts src/add-report-archive-record.ts src/create-report-output-settings-table.ts` → `pnpm --filter @workspace/api-server run seed:users` (uses `SEED_*_PASSWORD`).
- `lib/db` SSL: production + non-localhost forces SSL (`DB_SSL=false` throws); localhost dev defaults to no SSL. `setup-db.sh` at root is stale sample SQL — do not use for real setup.
- Codegen: `pnpm --filter @workspace/api-spec run codegen` after editing `openapi.yaml`.

## Tests
- Backend: `pnpm --filter @workspace/api-server run test` (`vitest run`). Focused: `test:unit`, `test:integration` (`src/__tests__/integration`, needs live Postgres + seeded users; `hookTimeout 60s` is load-bearing — nine files cold-import `app` in parallel, do not lower it).
- `vitest.config.ts` forces `.ts` resolution before `.js` because stale git-tracked `src/**/*.js` shadows exist next to sources. Test/edit only `.ts`; never import the `.js` shadows, do not "clean" them without checking git.
- Frontend: `PORT=3000 pnpm --filter ./artifacts/feeder-scanner run test` — `PORT` is required even for tests (Vite config throws without it).
- Smoke (no 5xx, non-mutating by design — mutations send `{}` and must 4xx): `node scripts/smoke-endpoints.mjs` (`SMOKE_BASE_URL`, optional `SMOKE_USER`/`SMOKE_PASSWORD`/`SMOKE_ROLE`, `SMOKE_PACE_MS=400`). Skips `POST /api/auth/login` in the unauth pass to save the login bucket.
- Full audit (needs seeded `operator1/qa1/engineer1/admin1` + stress data): `BASE_URL=http://localhost:3000 bash scripts/test-full-system.sh`. Assumes cookie auth + `X-Requested-With` on all calls.
- `scripts/ci/check-*.js|sh` are stubs that always exit 0 — do not treat them as real gates.
