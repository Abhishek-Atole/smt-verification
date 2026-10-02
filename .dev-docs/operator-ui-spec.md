# Operator UI spec — translated to this codebase

The original prompt was written against a Next.js + Prisma + NextAuth + React Router stack.
This is the same intent re-stated against what actually exists here, with a verdict per item:
**already built**, **partly built**, or **new work**.

---

## 0. Stack substitution — read this first

| The spec assumes | What this repo actually uses |
|---|---|
| Next.js 14 API routes (`src/app/api/**/route.ts`) | **Express 5** — `artifacts/api-server/src/routes/*.ts` |
| Prisma (`prisma.changeover`) | **Drizzle** — schema in `lib/db/src/schema/` |
| NextAuth.js (`getServerSession`, `authOptions`) | JWT cookie `smt_token`; `req.actor` inside handlers |
| React Router v6 (`useNavigate`) | **wouter** — `<Switch>/<Route>` in `src/App.tsx` (33 routes) |
| `npm run build` | `pnpm --filter ./artifacts/feeder-scanner run build` |
| `src/config/roleNav.ts` | **does not exist** — nav is `NAV_GROUPS` in `src/components/layout.tsx` |
| `src/components/layout/Sidebar.tsx` | **does not exist** — sidebar lives in `layout.tsx` |
| `src/context/AuthContext.tsx` | it is `src/context/auth-context.tsx` |
| `src/components/layout/AppHeader.tsx` | **does not exist** — header actions are in `layout.tsx:170+`; the app header is `AppShell.tsx:186` |
| roles `engineer`, `manager` | **do not exist** — real roles are `"supervisor" \| "qa" \| "operator" \| "admin" \| "storekeeper"` |

**Good news — the spec's suggested libraries are already installed:** `@tanstack/react-query`,
`zustand`, `date-fns`, `recharts`, `lucide-react`, `wouter`. No new dependency is needed by any item.

### The two things that break the most code if missed

1. **The user object is not `user.id`.** `useAuth()` returns
   `{ user: { userId, name, role, mustChangePassword }, loading, login, logout, changePassword }`.
   Every `user?.id` in the original spec must become `user?.userId`.
2. **Session status values are completely different.** The spec's
   `in_progress | verified | splicing | complete | aborted` do not exist. The real enum
   (`changeoverSessionStatusEnum`) is:
   `active · completed · cancelled · pending_qa · qa_in_review · qa_confirmed · handed_over · active_splicing · incomplete`

---

## 1. Verdict per prompt

| # | Spec item | Verdict |
|---|---|---|
| OP-1 | `roleNav.ts` | ⛔ **Regressive — do not do** |
| OP-2 | `useRoleGuard.ts` | 🟡 Partly built (server-side gating exists) |
| OP-3 | QA banner | ⛔ **Skip — redundant** (bell + toast already cover it) |
| OP-4 | My Sessions Today | ✅ **Built** — `pages/operator/my-sessions.tsx` |
| OP-5 | My Stats | ✅ **Built** — `pages/operator/my-stats.tsx` |
| OP-6 | `useSessionProgress` | 🟡 New hook, but the endpoint is `/summary` |
| OP-7 | Floor Mode | ✅ **Built** — `components/operator/floor-mode.tsx` |
| OP-8 | Notification Bell | ✅ **Already built** |
| OP-9 | today-summary API | ✅ **Built** — `routes/operator.ts` |
| OP-10 | qa-notifications API | ✅ **Already built** |
| OP-11 | my-stats API | ✅ **Built** — `routes/operator.ts` |
| OP-12 | Wiring | 🟡 Different files than named |

### Status update (2026-10-02)

- **OP-4 and OP-5 are done** — `pages/operator/my-sessions.tsx` and
  `pages/operator/my-stats.tsx`, routed at `/feeder/sessions/mine` and `/feeder/my-stats`
  (**operators only**), with a new **My Work** nav section. Verified in a browser.
  - OP-4 has **no `?operatorId=`** and no new endpoint: `GET /api/sessions` already scopes operators
    to their own changeovers. "Today" is filtered client-side.
  - Both routes are operator-only because `GET /api/sessions` returns *every* session to privileged
    roles — a supervisor opening a page titled "My Sessions Today" would see the whole floor's work.
  - The spec's `var(--bg)` / `var(--surface)` / `var(--border2)` **do not exist** in this codebase
    and would render nothing. The real tokens are `--background` / `--card` / `--border` /
    `--muted-foreground`, and chart strokes need `hsl(var(--token))` — the variables hold bare HSL
    triplets, not colours.
  - `JSX.Element` fails to compile (React 19 removed the global namespace); use `ReactNode`.
- **OP-3 needs no work — the banner would be a third copy.** QA decisions already call
  `pushNotification` with `eventClass: "qa_result"` (`verification.ts:1868`, `:1966`, `:2298`), the
  client already has both `NotificationBell` (badge + dropdown) and `NotificationFeedListener`
  (toasts), and `GET /api/notifications` already filters per-user server-side.
  - **Separate finding, not fixed:** those calls set `targetRole: "operator"` with **no
    `targetUserId`**, and `visibilityFilter` matches on `eq(targetRole, role)` — so every QA result
    is broadcast to *every* operator rather than the one who ran the session. Narrowing it means
    resolving the session's owner and setting `targetUserId` *instead of* `targetRole` (keeping both
    still matches everyone, since the filter is an OR). That changes who sees what, so it is a
    decision rather than a fix.
- **OP-9 and OP-11 are done** — `artifacts/api-server/src/routes/operator.ts`, mounted in
  `routes/index.ts`. Covered by `__tests__/integration/operator-scope.test.ts` (7 tests).
  Two deviations from the spec, both deliberate:
  - **No `?operatorId=`.** The spec's version accepts one and trusts it, which is an IDOR — any
    operator could read a colleague's numbers by editing the query string. Ownership is always the
    caller's, resolved through `changeover_operators` (accepted) exactly as `GET /api/sessions` does.
  - **`splicesToday` keys off `splice_records.spliced_by`**, not a join through
    `changeover_id` — that column holds two different formats and cannot be joined reliably.
- **The dashboard soft-delete scoping is already finished — this doc said otherwise.** Verified:
  9 of the 10 dashboard endpoints use the shared `scopedSessionIds`/`scopedScans` helpers in
  `routes/dashboard.ts`, and `analytics.ts` filters `deletedAt` on all four endpoints. The tenth,
  `/dashboard/splice-stats`, is deliberately unscoped with the reason documented at
  `dashboard.ts:438-446` (the dual-format `changeover_id` — confirmed: 3 rows bare id, 33 formatted).
  `__tests__/integration/dashboard-soft-delete.test.ts` passes 5/5.

---

## OP-1 — ⛔ do not apply

The spec asks to replace the nav with a hardcoded operator list and add `getNavForRole` /
`canAccessRoute`. Applying it would **remove two things this repo already has**:

- per-item role gating (`roles: ["qa","supervisor"]` on each entry, filtered at render), and
- the section/item ordering chosen today (Real-Time Dashboard before Analytics).

`roleNav.ts`, `getNavForRole` and `canAccessRoute` do not exist and are not needed — the nav
already filters by role. **If operator nav items change, edit `NAV_GROUPS` in
`src/components/layout.tsx` directly.**

---

## OP-2 — route guard

No `useRoleGuard` hook exists. Redirects happen inside `App.tsx` (it imports `Redirect`).
Translation:

- Redirect target for an unauthenticated user is **`/login`** (not `/login` with state — wouter
  has no `state`).
- Use `useLocation` from **wouter**, not react-router:
  `import { useLocation } from "wouter"` → `const [loc, navigate] = useLocation()`.
- Role checks that must hold belong on the **server** — `requireRole(...roles)` in
  `artifacts/api-server/src/middleware/auth.ts:93` already enforces them and returns 403.

---

## OP-3 — QA banner ⛔ skip (redundant)

There is no `pages/Dashboard.tsx`; the dashboard is **`src/pages/dashboard.tsx`** and already
branches by role. The operator branch was rebuilt recently and shows only:

- the last 4 completed sessions,
- the operator's active sessions,
- the Start Session button.

So the spec's "active session card + no-session card" is **already there in spirit**. What is
genuinely missing is the **QA alert banner** — which depends on OP-10, and that already exists
(see below).

---

## OP-4 — My Sessions Today ✅ built

New page. Route `/feeder/sessions/mine` in `App.tsx`. **The endpoint already exists**: `GET /api/sessions`
(`routes/sessions.ts:989`) is `requireRole("operator","qa","supervisor","admin")` and already
scopes operators to their own changeovers (creator or accepted handover co-owner — "Module 2.2").
So no `?operatorId=` is needed or wanted: asking for another operator's id must not be possible.

Map the spec's statuses to the real enum (table in §0). "Today" must be computed server-side or
from `start_time` — note session timestamps have a known IST-naive skew.

---

## OP-5 — My Stats ✅ built

New page. **The endpoint is already built** — `GET /api/operator/my-stats?days=N` in
`routes/operator.ts`, returning `{ stats, dailyTrend, accuracy }`. `recharts` is installed, so the
chart code in the spec works as written; point it at the real response shape.

(The dashboard soft-delete scoping this used to depend on is finished — see the status note above.)

---

## OP-6 — progress hook

`/api/changeovers/:id/progress` does not exist. The real endpoint is
**`GET /api/sessions/:id/summary`**, which returns:

```
{ totalBomItems, scannedCount, okCount, rejectCount, missingCount, completionPercent, durationMinutes }
```

Rewrite the hook against that shape. `completionPercent` is the progress percentage;
`scannedCount`/`totalBomItems` are the numerator/denominator.

---

## OP-7 — Floor Mode 🔵 new

Purely client-side, no API needed, so this translates almost unchanged. Two notes:

- The full-screen scan UI should reuse the existing active-session page rather than duplicate the
  scan pipeline. Pick the real route from `App.tsx` rather than inventing `/feeder/sessions/:id`.
- `F11` is already the browser's fullscreen key; the spec's `preventDefault()` approach fights it.
  Prefer a non-conflicting shortcut (e.g. `F9`) or rely on the button only.

---

## OP-8 — Notification Bell ✅ already built

**`src/components/NotificationBell.tsx` already exists** and is already mounted — `layout.tsx:13`
imports it and it renders in the desktop controls block at `layout.tsx:170`.

The backend is built too:

- `GET /api/notifications` — `routes/notifications.ts:26` (limit, filters, ordered desc)
- `POST /api/notifications/seen` — `routes/notifications.ts:73`
- `notifications` table + `notification_seen` table (per-user read state)
- `pushNotification(input)` — `lib/notify.ts:29`

**Do not create a second bell.** If the operator needs QA approve/reject alerts, add a
`pushNotification` call with `targetRole`/`targetUserId` at the QA decision site — the bell will
pick it up with no client change.

---

## OP-9 / OP-10 / OP-11 — the backend three

| Spec route | Reality |
|---|---|
| `/api/operator/qa-notifications` | ✅ **Already covered** by `GET /api/notifications` |
| `/api/operator/today-summary` | 🔵 New |
| `/api/operator/my-stats` | 🔵 New |

For the two new ones, substitutions:

| Prisma | Drizzle |
|---|---|
| `prisma.changeover` | `changeover_sessions` (`sessionsTable`) |
| `prisma.spliceRecord` | `splice_records` (`spliceRecordsTable`) |
| `prisma.auditLog` | `audit_logs` — event names are strings, not an `eventType` enum |
| `getServerSession(authOptions)` | `req.actor` inside a `requireRole(...)` handler |
| `{ status: 401 }` on missing session | handled by middleware; return 403 for role failures |

**Audit-log caveat:** `audit_logs` is an append-only HMAC-chained table. It is **never** to be
deleted or mutated — read-only aggregation is fine, writes must go through the `auditLog()` helper.

---

## OP-12 — wiring, with the correct file names

| Spec file | Real file |
|---|---|
| `src/pages/Dashboard.tsx` | `src/pages/dashboard.tsx` |
| `src/App.tsx` router | ✅ correct — wouter `<Switch>/<Route>` |
| `src/components/layout/AppHeader.tsx` | `src/components/layout.tsx` (`:170+` controls) + `AppShell.tsx` (`:186` header) |
| `src/components/layout/AppShell.tsx` | `src/components/AppShell.tsx` |

Do **not** add `NotificationBell` or a bell import — it is already there.

---

## Recommended order of work

1. ~~**OP-9 today-summary + OP-11 my-stats**~~ — ✅ done, `routes/operator.ts`.
2. ~~**Finish the dashboard soft-delete scoping**~~ — ✅ already done (see status note above).
3. **OP-4 My Sessions Today** — new page on an existing endpoint; highest operator value.
4. **OP-3 QA banner** — small; wire `pushNotification` at the QA decision, banner reads `/api/notifications`.
5. **OP-7 Floor Mode** — self-contained, no backend.
6. **OP-5 My Stats page** — last; the endpoint it needs now exists.
7. **OP-1, OP-8, OP-10** — skip: already built or regressive.
