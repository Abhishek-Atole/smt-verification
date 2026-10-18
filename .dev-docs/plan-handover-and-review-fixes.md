# Build plan — shift handover feature + outstanding review fixes

**Written 2026-09-18.** Supersedes nothing; this is a *build* plan. The requirement source for the
handover work is `changeover-handover-implementation-spec.md` (Modules 3, 4, 6), which already
specifies most of it — see the as-built note at 4.8 for what is genuinely missing.

---

## STATUS — updated 2026-09-19

**Parts 1 and 2 are COMPLETE. All 22 review findings are resolved.** Outcome, by chunk:

| Chunk | Findings | Built | Skipped |
|---|---|---|---|
| A — handover server logic | 7, 8, 9, 10 | 2 | 9 (deliberate, first-accept-wins) · 10 (invalid) |
| B — handover read-only on the client | 12, 13, 16, 17 | 4 | — |
| C — BOM line/machine assignment | 2, 14, 15 | 2 | 14 (overtaken by the 09-18 rework) |
| D — line & program validation | 4, 5, 6 | 3 | — |
| E — deviation decisions | 3, 1 | 2 | — |
| F — break-glass script | 19, 20, 21 | 3 | — |
| G — settings, migration, credential | 11, 18, 22 | 2 | 22 (never committed; risk addressed) |

**18 built · 1 no-change by decision · 3 skipped as invalid or overtaken.** Full reasoning is in
`decision.md` under "Review chunk A…G".

**Verification at the end of Part 2:** api-server and feeder-scanner typechecks clean; integration
suite **13 files / 83 passed / 4 skipped / 0 failed**; feeder-scanner unit suite **58 passed**. Five new
integration tests, each confirmed to fail against the pre-fix code.

**PART 3 IS COMPLETE — 3.1, 3.2, 3.3 and 3.4 are all built.** What that added:

- **3.1** — `productionQty` on the handover row, required, refused when blank; the outgoing operator's
  modal collects it and the pending list returns it.
- **3.2** — supervisor + QA required at accept, stored on the handover row (NOT over the session's
  creation-time pair), collected by a form dialog.
- **3.3** — the accept form extracted into a shared `HandoverAcceptDialog`; a global `HandoverLoginPrompt`
  mounted in the app shell shows it wherever the receiving operator lands, dismissing per handover id.
- **3.4** — the session report carries a `handovers[]` array: both operators, the shift's production and
  remark, and the continuation supervisor/QA.

**Verification at the end of Part 3:** api-server and feeder-scanner typechecks clean; integration suite
**13 files / 87 passed / 4 skipped / 0 failed**; feeder-scanner unit suite **58 passed**.

**Data model:** migration `0011_handover_shift_segment_fields.sql` adds three nullable columns to
`changeover_operators`. **Applied to the dev database and to `smtverify_scratch`**; it is idempotent.

**Outstanding, needing the user:**

1. `systemctl restart smtverify-api` — **nothing built on 2026-09-18/19 is live until this runs.** The
   tagged-BOM guard removal, all of Part 3's API changes and the report field are built, not served.
2. **Part 3 is not browser-verified at all.** In particular the login popup (3.3), the accept form, and
   the handover modal's new field have no automated coverage — they are the pieces that need eyes.
3. The dead `feeder-verification/` directory — **deleted** on the user's instruction.
4. `reset-admin.mjs` casts the role to `"UserRole"`, a type that exists only where the legacy enum
   survives — **the break-glass tool does not run on a schema-fresh database.** Needs a decision.
5. Chunk B of the review fixes is typecheck-verified only (needs a browser check).
6. Two scratch databases exist locally: `smtverification_test` (3 tables owned by `postgres`, needs
   superuser to repair) and `smtverify_scratch` (clean).

---

## How this plan is organised, and why

Two tracks:

- **Part 1–2 — close the code-review findings.** 22 findings arrived from an automated review. The
  previous session tried to fix them all in one pass and died on a context overflow (1,066,905
  tokens against a 1,048,576 limit) before landing a single one. The user's instruction was
  *"proceed with small context chunks and resolve them one by one"*. That is why Part 2 is split
  into six chunks rather than one sweep.
- **Part 3 — build the shift-handover feature** the user described from the live screen.

**Every item follows the same loop:** verify the finding against *current* code (line numbers in the
review are stale; several have already been overtaken by work on 2026-09-17/18) → make the change →
typecheck + test → append a `decision.md` entry. Findings that turn out to be invalid are skipped
with the reason recorded, not silently dropped.

**Context discipline:** work one numbered item at a time. Do not batch edits across chunks.

---

# PART 1 — Handover server logic (review chunk A)

Four findings. Verdicts below are from reading the current code, not from the review's line numbers.

## A1 · Finding 7 — `fromOperatorId` records the initiator, not the relieved owner

**Verdict: valid.** `sessions.ts`, handover initiate route.

**The defect.** `fromOperatorId: actor.id` is written on every handover row. The route authorises
*privileged roles* (qa/supervisor/admin) as well as owners, so when a supervisor initiates on an
operator's behalf, `from_operator_id` names the supervisor. That column is not informational — the
guards read it as "the operator being relieved":

- `hasOutgoingHandover(sessionId, actorId)` → the actor goes **read-only** (`sessions.ts:112`).
- `ownedSessionIds`'s `NOT EXISTS` clause → the actor is **released from the single-active guard**
  (`session-guards.ts:78-84`).

So with S (supervisor) initiating for A (operator):

| | today |
|---|---|
| A — the person actually working it | stays writable, stays blocked from their next changeover |
| S — never ran it | wrongly read-only, wrongly unblocked |
| A is told the changeover moved | **never** — the accept notification targets `from_operator_id` |

The first row is the serious one: A and B can both write one changeover, which is precisely what the
read-only guard exists to prevent.

**Decision (user, 2026-09-18): require the initiator to be an accepted owner.** Supervisors keep the
ability to *receive* a handover (the optional `toSupervisorId` recipient, inserted directly as
`accepted`) but may no longer *start* one on someone else's behalf.

**Why this over resolving the outgoing owner:** `sessions` has no `operator_id`, only
`operator_name`, and after a handover the giver *and* recipient both keep `accepted` rows — so "the
current owner" is genuinely ambiguous at 2+ owners and would need a tie-break rule invented to
support a path the UI never takes.

**Change:** in the initiate route, replace the privileged-role branch with an accepted-owner check
(reuse the route's existing ownership lookup). Refuse non-owners with 403 and a message that names
the alternative. Keep `toSupervisorId` as a recipient.

**Watch:** the authz block currently allows qa/supervisor/admin — confirm the existing tests and the
handover tests still describe the new behaviour, and that `handover_added` audit still records the
actor.

**Verify:** a supervisor initiating for an operator is refused 403; an owner still succeeds; the
`from_operator_id` on the created row equals the initiating owner.

## A2 · Finding 8 — the immediate hand-back branch never updates `operator_name`

**Verdict: valid.** `sessions.ts`, the `existingRecipient?.status === "accepted"` branch.

**The defect.** `sessions.operator_name` is what the report shows as the Operator. It is written at
creation and updated in exactly one other place — the **accept** handler, wrapped in the same
transaction that flips the row to `accepted` (`verification.ts:2853-2856`). The immediate hand-back
branch does not do it.

Sequence: A creates → A hands to B → B accepts (`operator_name` = B) → B hands back to A. A already
has an `accepted` row, so the branch runs and updates only A's row's `from_operator_id`. The session
still reports **B** as the operator while A is running it.

**Note the review's wording is backwards.** It says to set "the handing-back operator's name" —
that is B, the person giving it away. The correct value is the **recipient's** name (`toOperator`),
matching the accept handler, because the recipient is who now owns it.

**Change:** in that branch, update `sessions.operator_name` to `toOperator.name` alongside the
existing `changeover_operators` update.

**Watch:** the branch's own comment explains why role/status are deliberately left alone — that
reasoning still holds and must not be disturbed. Keep the change to `operator_name` only.

**Verify:** a hand-back flips the reported Operator back to the returning operator.

## A3 · Finding 9 — a second pending handover is not blocked

**Verdict: valid finding, but no change — by decision.**

The review asks to refuse a second handover while one is pending. **Decision (user, 2026-09-18):
leave it.** The intended behaviour is first-accept-wins: A may hand to B and to C, and whichever
accepts first becomes the owner.

**Recorded, not silently dropped.** Two consequences worth writing into `decision.md`:

1. **No supersede signal.** If A hands to B then changes their mind and hands to C, B's pending row
   stays live and B can still accept later. Nothing tells B they were superseded.
2. **There is no withdraw/cancel route** anywhere — only initiate, accept, reject, and the reads. So
   the sender cannot retract. This is *why* blocking was rejected: blocking would strand the sender
   with no way out.

**No code change.** A `decision.md` entry recording the choice and these two consequences.

## A4 · Finding 10 — wrap the post-commit `pushNotification` calls in try/catch

**Verdict: INVALID — skip.** No change.

`pushNotification` already wraps its insert in try/catch and logs a warning
(`lib/notify.ts:44-46`). It returns `Promise<void>` and cannot reject, so a try/catch at the call
sites would be unreachable code. The project's own guidelines rule out error handling for
impossible scenarios; this finding is exactly that.

---

# PART 2 — Remaining review findings (18)

Each needs the same treatment as Part 1: verify against current code before changing anything.
Verdicts are unknown until then — the review's line numbers are stale and two findings
(NewSession.tsx 148/264) have already been partially overtaken by the step-3 rework on 2026-09-18.

| Chunk | Items | Files |
|---|---|---|
| **B** · Handover client read-only | 4 | `ActiveSession.tsx` (×2), `Splicing.tsx` (×2) |
| **C** · BOM line/machine assignment | 3 | `bom.ts`, `NewSession.tsx` (×2) |
| **D** · Line & program validation | 3 | `lines.ts` (×2), `programs.ts` |
| **E** · Deviations QA conflict | 2 | `deviations.ts`, `deviations.test.ts` |
| **F** · reset-admin script | 3 | `scripts/reset-admin.mjs` (×3) |
| **G** · Misc | 3 | `VerificationSettings.tsx`, migration `0007`, `feeder-verification/.env.example` |

**Known already:**

- **C1 (`NewSession.tsx:264`)** — asks to split `bomIsTagged` into separate line/machine flags and to
  make a BOM with `lineId` but no `machineId` clear the machine. **Largely overtaken**: the 2026-09-18
  rework deleted `bomIsTagged`, the machine scanner, and the BOM→picker sync effect entirely. Re-verify;
  probably a skip.
- **C2 (`NewSession.tsx:148`)** — the programs fetch does `if (!res.ok) return;` without clearing
  `programs` or resetting `programId`, so switching from a machine that loaded to one that fails
  leaves the previous machine's programs selectable. **Still valid.** Note `programId` is already
  reset at the top of the effect; the leak is that `programs` keeps its old contents. This is the same
  class of bug the 2026-09-17 fix addressed for the line change, so fix it the same way.
- **G3 (`feeder-verification/.env.example`)** — a real password is committed in the example URL.
  **Open decision:** that whole directory is an untracked, dead Next.js vestige (only `.env`,
  `.env.example`, `next-env.d.ts`, a `node_modules` symlink). Deleting it solves the finding outright.
  Awaiting the user's call.

---

# PART 3 — Shift handover feature

Source: spec Module 4. Already built: initiate + accept/reject, ownership transfer, the giver going
read-only, dual visibility after accept, chained handovers.
**Not built:** 4.4 (login popup), 4.5 (supervisor + QA gate), per-shift production, and the 4.7
report fields that depend on them.

## Data model — one row per shift segment

`changeover_operators` already *is* the handover row (`from_operator_id`, `notes`, `accepted_at`,
`status`). One handover = one shift segment, filled from both ends:

| Field | Filled by | Status |
|---|---|---|
| `from_operator_id` | outgoing, at initiate | ✓ exists |
| `operator_id` | outgoing picks the next operator | ✓ exists |
| `notes` (the remark) | outgoing, at initiate | ✓ exists |
| **`production_qty`** | outgoing, at initiate | ✗ NEW |
| **`supervisor_name`** | incoming, at accept | ✗ NEW |
| **`qa_name`** | incoming, at accept | ✗ NEW |
| `accepted_at` | incoming, at accept | ✓ exists |

**Decision (user, 2026-09-18): `production_qty` is that shift's own output, not a running total.**
A enters what the morning shift produced (1200); B later enters what the second shift produced (900).
Session total is their sum. This is why it belongs on the segment row and not on `sessions` — the
existing `sessions.total_production_quantity` stays what Module 3.1 already defines it as, the
figure entered at *closure*.

**Why three nullable columns on `changeover_operators` rather than a new table:** the row already
represents exactly one handover, already carries the from/to pair and the remark, and already has
the unique index on `(session_id, operator_id)`. A new table would duplicate all of it.

**Not migrations-free:** needs a schema change in `lib/db/src/schema/sessions.ts` plus a raw-SQL
migration under `migrations/ops/` (following `0007_…`). All three columns nullable — every existing
row predates them, and a rejection or a legacy row must not break.

**Do NOT build on:** `session_handovers` / `changeover_sessions` (text `SMT_…` ids) — 0 rows, unused;
and the deprecated `POST /api/verification/handover/:sessionId` initiate route. Spec 4.8 says so
explicitly.

## 3.1 · Per-shift production at handover

- **API:** initiate route accepts `productionQty` (integer, ≥ 0) and stores it on the row.
- **UI:** `HandoverModal.tsx` gains a "Production this shift" number input beside the existing
  operator picker and notes.
- **OPEN — required or optional?** Module 3.1 makes the *closure* quantity required. Making this one
  required too is consistent, but it would block a handover if the operator does not know the figure.
  **Needs the user's call before building.**

## 3.2 · Supervisor + QA required at accept (spec 4.5)

- **API:** the accept route currently takes **no body** (`verification.ts`, accept handler). It must
  accept `supervisorName` + `qaName`, validate both are non-empty, and write them to the row — in the
  same transaction that flips `status → 'accepted'`, so a half-accepted row cannot exist.
- **UI:** the accept form gains two dropdowns ("Continue Changeover" disabled until both are set).
- **Stored on the segment row, not on `sessions`.** The session changes hands more than once; writing
  these to `sessions.supervisor_name` / `qa_name` would overwrite the original for the whole session.

## 3.3 · Centred login popup (spec 4.4)

- **Today:** a persistent banner on the dashboard, polled every 30s (`pages/dashboard.tsx:273-310`).
  Accept/reject live inline. Nothing appears on the session page (recorded in `flow.md` §9).
- **Spec:** a popup in the middle of the screen on login showing Line number, changeover ID, previous
  operator name, and current step status.
- **Change:** promote the banner to a modal, mounted where it is visible regardless of the current
  page — `flow.md` §9 notes the layout header and App shell have mount slots for a global overlay.
  Keep the 30s poll; do not add a new transport.

## 3.4 · Report fields (spec 4.7, Module 6)

Once 3.2 exists, the report can carry what 4.7 and 6.1 ask for:

- both operator names, per segment
- handover timestamp and continuation timestamp
- supervisor and QA **selected at continuation** (distinct from the session-level pair)
- shift-wise production quantity — which Module 6.3 already asks to group by

**OPEN — does the session-level `supervisor_name` / `qa_name` stay?** Those are captured at session
*creation* and every existing report uses them. Adding per-segment values creates two answers to
"which supervisor". Proposal: keep the session-level pair as the creation-time record and label the
per-segment ones as the continuation record. **Confirm before building.**

---

# Order of work

1. **A1** — require an owner to initiate (small, closes a write-integrity hole)
2. **A2** — hand-back updates `operator_name`
3. **A3/A4** — `decision.md` entry only; no code
4. **Part 2, chunks B → G** — one chunk at a time, verify-then-fix, skipping what is already fixed
5. **Part 3** — 3.1 → 3.2 → 3.3 → 3.4 (each depends on the one before: 3.4 needs 3.2's data)

Part 3 needs a migration, so it goes last and lands as its own step, not mixed with finding fixes.

# Open decisions blocking work

| # | Question | Blocks |
|---|---|---|
| 1 | `production_qty` required or optional at handover? | 3.1 |
| 2 | Keep the session-level supervisor/QA alongside the per-segment pair? | 3.4 |
| 3 | Delete the dead `feeder-verification/` dir, or just scrub its example? | G3 |

# Risks

- **The API runs a prebuilt `dist`.** Server-side edits are invisible until
  `pnpm --filter @workspace/api-server run build` + `systemctl restart smtverify-api`. The build was
  run on 2026-09-18 but **the service was not restarted**, so today's `sessions.ts` change is not live
  yet. Any handover test against the dev server before that restart tests old code.
- **Nothing in Part 1–3 has been browser-verified.** No automated test covers the handover flows
  end to end; the existing suites are unit tests plus the integration set.
- **Migration ordering.** Part 3's columns are nullable and additive, so old code keeps working
  against the new schema — but the reverse is not true, so the migration must land before the API
  that reads those columns.
