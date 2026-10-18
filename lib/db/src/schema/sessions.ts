import { pgTable, serial, text, integer, doublePrecision, timestamp, boolean, index, uniqueIndex, pgEnum, uuid, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { bomsTable } from "./bom";
import { usersTable } from "./users";
import { approversTable } from "./approvers";
import { masterListsTable } from "./master_lists";
import { programsTable } from "./programs";

export const changeoverSessionStatusEnum = pgEnum("changeover_session_status", [
  "active",
  "completed",
  "cancelled",
  "pending_qa",
  "qa_in_review",
  "qa_confirmed",
  "handed_over",
  "active_splicing",
  "incomplete",
]);
export const qaResultEnum = pgEnum("qa_result", [
  "pass",
  "fail",
  "alternate_accepted",
  "pending",
]);
export const feederScanStatusEnum = pgEnum("feeder_scan_status", ["verified", "failed", "duplicate"]);

export const sessionsTable = pgTable("sessions", {
  id: serial("id").primaryKey(),
  bomId: integer("bom_id").references(() => bomsTable.id),
  // The BOM items AS THEY WERE when this changeover started. Reports read this instead of the
  // live BOM so that editing a BOM cannot rewrite a finished changeover's history.
  //
  // Without it, `missing` and `completionPercent` are computed by comparing the CURRENT
  // bom_items against the scans taken at the time — so renaming a feeder made a completed
  // changeover report it as missing, trashing items shrank the denominator, and sessions
  // 12/17/19 were left reporting 300% (three verified feeders against a BOM that now holds one).
  //
  // Same reasoning as the 200%-QA flag snapshotted at splicing submission: a setting that can
  // change later must not retroactively change what a finished record says.
  //
  // Nullable, and that is load-bearing: every session that predates this has none, and the
  // report falls back to the live BOM for those, so the change is inert until a session is
  // backfilled. Free-scan sessions (no bomId) legitimately stay null.
  bomSnapshot: jsonb("bom_snapshot"),
  companyName: text("company_name").notNull(),
  customerName: text("customer_name"),
  panelName: text("panel_name").notNull(),
  // Free Scan Mode has no BOM to derive a product/panel name from, so the
  // supervisor types the PCB name manually. Nullable; populated only for
  // free-scan sessions (mirrored into panel_name too for existing reports).
  pcbName: text("pcb_name"),
  supervisorName: text("supervisor_name").notNull(),
  operatorName: text("operator_name").notNull(),
  qaName: text("qa_name"), // QA personnel name
  engineerName: text("engineer_name"), // Engineer personnel name
  shiftName: text("shift_name").notNull(),
  shiftDate: text("shift_date").notNull(),
  logoUrl: text("logo_url"),
  productionCount: integer("production_count").default(0),
  verificationMode: text("verification_mode").notNull().default("AUTO"),
  status: text("status").notNull().default("active"),
  // Phase 1.4 — set when the stale-session background job promotes this changeover to QA, so a
  // session can never be promoted without the mark. NULL means a human submitted it (or it predates
  // this column). Never cleared.
  autoSubmittedAt: timestamp("auto_submitted_at"),
  // How many feeders were missing AT THE MOMENT of auto-submission. A historical fact, never
  // recomputed: QA working the queue afterwards would drive a live count to zero and make the flag
  // read as a clean submission. NULL exactly when autoSubmittedAt is NULL.
  autoSubmittedMissingCount: integer("auto_submitted_missing_count"),
  startTime: timestamp("start_time").defaultNow().notNull(),
  endTime: timestamp("end_time"),
  // Splicing 200% QA deadline. Stamped when the operator submits splicing to QA
  // (qa_confirmed -> splicing_pending_qa). QA must confirm within 2h; the queue
  // renders a countdown and flags overdue rows. Display-only — never auto-closes.
  splicingSubmittedAt: timestamp("splicing_submitted_at"),
  machineName: text("machine_name"),
  lineName: text("line_name"),
  // Machine program used for this changeover, and the line it ran on. Both are additive:
  // line_name/machine_name above stay as the free-text record they have always been, so
  // every historical session and report keeps rendering. These carry the structured,
  // filterable reference for new sessions.
  lineId: integer("line_id").references(() => approversTable.id),
  machineId: integer("machine_id").references(() => masterListsTable.id),
  programId: uuid("program_id").references(() => programsTable.id),
  // 200% QA verification, snapshotted at submission so flipping the admin setting never
  // changes a changeover already in the QA queue. NULL means "created before this existed"
  // and is read as TRUE — the behaviour every existing session already went through.
  // splicing_qa_mode records how the gate was satisfied: 'qa' | 'auto'.
  splicingQaRequired: boolean("splicing_qa_required"),
  splicingQaMode: text("splicing_qa_mode"),
  // The LOADING gate's equivalent. loading_qa_required is snapshotted when the load completes
  // (NULL = created before this existed, read as TRUE), and loading_qa_mode records how it was
  // satisfied: 'qa' | 'auto'. Mirrors the splicing pair exactly, including the reason — an
  // auto-confirmed load must never be mistakable for one a QA officer confirmed.
  loadingQaRequired: boolean("loading_qa_required"),
  loadingQaMode: text("loading_qa_mode"),
  // Module 1: BOM verification skip + single-approver gate. When skipped, either
  // a QA or a Supervisor (one is sufficient) must approve before progression.
  bomVerificationSkipped: boolean("bom_verification_skipped").notNull().default(false),
  bomSkipApproverRole: text("bom_skip_approver_role"), // "qa" | "supervisor"
  bomSkipApproverName: text("bom_skip_approver_name"),
  bomSkipApprovalAt: timestamp("bom_skip_approval_at"),
  bomSkipApprovalRemarks: text("bom_skip_approval_remarks"),
  // Module 3: production data captured at changeover closure. total_output_units
  // = total_production_quantity * bom.cavity_count (computed server-side).
  totalProductionQuantity: integer("total_production_quantity"),
  currentCycleTime: doublePrecision("current_cycle_time"),
  totalOutputUnits: integer("total_output_units"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  deletedAt: timestamp("deleted_at"), // Soft delete timestamp
  deletedBy: text("deleted_by"), // User who deleted
});

export const scanRecordsTable = pgTable(
  "scan_records",
  {
    id: serial("id").primaryKey(),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessionsTable.id, { onDelete: "restrict" }),
    feederNumber: text("feeder_number").notNull(), // Legacy
    feederId: integer("feeder_id"), // New: Reference to feeders table
    spoolBarcode: text("spool_barcode"),
    status: text("status").notNull(),
    partNumber: text("part_number"),
    componentId: integer("component_id"), // New: Reference to components table
    scannedMpn: text("scanned_mpn"), // New: Actual MPN scanned
    lotNumber: text("lot_number"), // New: Component lot
    dateCode: text("date_code"), // New: Manufacturing date code
    reelId: text("reel_id"), // New: Physical reel ID
    alternateUsed: boolean("alternate_used").default(false), // New: Was this an alternate?
    validationResult: text("validation_result"), // 'pass', 'alternate_pass', 'mismatch', 'alternate_not_found'
    internalIdScanned: text("internal_id_scanned"), // NEW: Internal ID scanned (optional)
    verificationMode: text("verification_mode").notNull().default("AUTO"), // 'AUTO' or 'MANUAL'
    matchScore: integer("match_score"), // NEW: 0-100 percentage match score from fuzzy matching
    matchingAlgorithm: text("matching_algorithm"), // NEW: 'exact' | 'fuzzy' | 'normalized'
    expectedValue: text("expected_value"), // NEW: What the system expected to match
    suggestions: text("suggestions"), // NEW: JSON array of alternative matches
    description: text("description"),
    location: text("location"),
    scannedAt: timestamp("scanned_at").defaultNow().notNull(),
  },
  (table) => ({
    sessionIdIdx: index("scan_records_session_id_idx").on(table.sessionId),
    feederIdIdx: index("scan_records_feeder_id_idx").on(table.feederId),
    scannedMpnIdx: index("scan_records_scanned_mpn_idx").on(table.scannedMpn),
    verificationModeIdx: index("scan_records_verification_mode_idx").on(table.verificationMode), // NEW
  })
);

export const spliceRecordsTable = pgTable("splice_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  changeoverId: text("changeover_id").notNull(),
  feederNumber: text("feeder_number"),
  lineItemId: uuid("line_item_id"),
  oldSpoolMpn: text("old_spool_mpn"),
  oldSpoolLot: text("old_spool_lot"),
  newSpoolMpn: text("new_spool_mpn"),
  newSpoolLot: text("new_spool_lot"),
  splicedBy: uuid("spliced_by"),
  splicedAt: timestamp("spliced_at").defaultNow().notNull(),
  oldSpoolLotCode: text("old_spool_lot_code"),
  newSpoolLotCode: text("new_spool_lot_code"),
  oldSpoolMatchedField: text("old_spool_matched_field"),
  newSpoolMatchedField: text("new_spool_matched_field"),
  allocationVerified: boolean("allocation_verified").default(false),
  oldSpoolPayload: jsonb("old_spool_payload"),
  newSpoolPayload: jsonb("new_spool_payload"),
  validationWarnings: jsonb("validation_warnings").default([]),
  durationSeconds: integer("duration_seconds"),
  qaVerifiedById: uuid("qa_verified_by_id").references(() => usersTable.id),
  qaVerifiedAt: timestamp("qa_verified_at"),
  qaResult: qaResultEnum("qa_result"),
});

export const changeoverSessionsTable = pgTable(
  "changeover_sessions",
  {
    id: text("id").primaryKey(), // Format: SMT_YYYYMMDD_NNNNNN
    operatorId: uuid("operator_id")
      .notNull()
      .references(() => usersTable.id),
    bomId: integer("bom_id")
      .notNull()
      .references(() => bomsTable.id, { onDelete: "restrict" }),
    verificationMode: text("verification_mode").notNull().default("AUTO"),
    status: changeoverSessionStatusEnum("status").notNull().default("active"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
    qaVerifiedById: uuid("qa_verified_by_id").references(() => usersTable.id),
    qaVerifiedAt: timestamp("qa_verified_at"),
    qaVerificationMethod: text("qa_verification_method"),
    qaDiscrepancyFound: boolean("qa_discrepancy_found").default(false),
    handedOverToOperatorId: uuid("handed_over_to_operator_id").references(() => usersTable.id),
    handedOverToSupervisorId: uuid("handed_over_to_supervisor_id").references(() => usersTable.id),
    handedOverAt: timestamp("handed_over_at"),
    handoverAcceptedAt: timestamp("handover_accepted_at"),
    handoverAcceptedById: uuid("handover_accepted_by_id").references(() => usersTable.id),
    changeoverOperatorId: uuid("changeover_operator_id").references(() => usersTable.id),
    changeoverSupervisorId: uuid("changeover_supervisor_id").references(() => usersTable.id),
    splicingOperatorId: uuid("splicing_operator_id").references(() => usersTable.id),
    qaLockExpiresAt: timestamp("qa_lock_expires_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    operatorIdIdx: index("changeover_sessions_operator_id_idx").on(table.operatorId),
    bomIdIdx: index("changeover_sessions_bom_id_idx").on(table.bomId),
    verificationModeIdx: index("changeover_sessions_verification_mode_idx").on(table.verificationMode),
    statusIdx: index("changeover_sessions_status_idx").on(table.status),
    qaVerifiedByIdIdx: index("changeover_sessions_qa_verified_by_idx").on(table.qaVerifiedById),
    handedOverToOperatorIdIdx: index("changeover_sessions_handed_over_to_op_idx").on(table.handedOverToOperatorId),
    splicingOperatorIdIdx: index("changeover_sessions_splicing_op_idx").on(table.splicingOperatorId),
  })
);

export const feederScansTable = pgTable(
  "feeder_scans",
  {
    id: serial("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => changeoverSessionsTable.id, { onDelete: "restrict" }),
    feederNumber: text("feeder_number").notNull(),
    scannedValue: text("scanned_value").notNull(),
    matchedField: text("matched_field"),
    matchedMake: text("matched_make"),
    lotCode: text("lot_code"),
    verificationMode: text("verification_mode").notNull().default("AUTO"),
    status: feederScanStatusEnum("status").notNull(),
    scannedAt: timestamp("scanned_at").defaultNow().notNull(),
    operatorId: uuid("operator_id")
      .notNull()
      .references(() => usersTable.id),
    qaVerifiedById: uuid("qa_verified_by_id").references(() => usersTable.id),
    qaVerifiedAt: timestamp("qa_verified_at"),
    qaResult: qaResultEnum("qa_result"),
    qaNotes: text("qa_notes"),
  },
  (table) => ({
    sessionIdIdx: index("feeder_scans_session_id_idx").on(table.sessionId),
    feederNumberIdx: index("feeder_scans_feeder_number_idx").on(table.feederNumber),
    verificationModeIdx: index("feeder_scans_verification_mode_idx").on(table.verificationMode),
    statusIdx: index("feeder_scans_status_idx").on(table.status),
    operatorIdIdx: index("feeder_scans_operator_id_idx").on(table.operatorId),
    qaResultIdx: index("feeder_scans_qa_result_idx").on(table.qaResult),
  })
);

export const sessionHandoversTable = pgTable("session_handovers", {
  id: serial("id").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => changeoverSessionsTable.id),
  fromOperatorId: uuid("from_operator_id")
    .notNull()
    .references(() => usersTable.id),
  fromSupervisorId: uuid("from_supervisor_id")
    .references(() => usersTable.id),
  toOperatorId: uuid("to_operator_id")
    .notNull()
    .references(() => usersTable.id),
  toSupervisorId: uuid("to_supervisor_id")
    .references(() => usersTable.id),
  initiatedAt: timestamp("initiated_at").defaultNow().notNull(),
  acceptedAt: timestamp("accepted_at"),
  status: text("status").notNull().default("pending"),
  notes: text("notes"),
});

// Module 2.2/4.3: co-ownership of a changeover (legacy sessionsTable). Creator
// is inserted on session start; handover recipients are added later (Module 4),
// so both operators retain access. Access filtering joins on this table.
//
// Module 4 (2026-08-30): handover recipients are added as `status='pending'` and
// gain access only once they Accept (status→'accepted'); creator rows default to
// 'accepted'. `fromOperatorId`/`notes` carry the incoming-handover banner data
// (who handed over + why) so the recipient's pending-handover list reads from
// this table — the live session model — rather than the unused session_handovers.
export const changeoverOperatorsTable = pgTable(
  "changeover_operators",
  {
    id: serial("id").primaryKey(),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessionsTable.id, { onDelete: "cascade" }),
    operatorId: uuid("operator_id")
      .notNull()
      .references(() => usersTable.id),
    role: text("role").notNull().default("creator"), // "creator" | "handover"
    status: text("status").notNull().default("accepted"), // "accepted" | "pending" | "rejected"
    fromOperatorId: uuid("from_operator_id").references(() => usersTable.id), // initiator of a handover row
    notes: text("notes"),
    // ── One handover row = one shift SEGMENT, filled from both ends ──────────────
    // The outgoing operator records what the shift produced and any remark on the way out
    // (production_qty + notes); the incoming operator records which supervisor and QA they
    // are continuing under at the moment they accept (supervisor_name + qa_name, spec 4.5).
    //
    // production_qty is that shift's OWN output, not a running total — the shifts sum to the
    // session's total, and no operator has to know what came before them. It sits on the
    // segment rather than on sessions because sessions.total_production_quantity is already
    // spoken for: it is the figure entered at CLOSURE (Module 3.1).
    //
    // All three are nullable for the same reason: every row that predates this change has
    // none of them, and a rejected handover never reaches the accept step at all.
    productionQty: integer("production_qty"),
    supervisorName: text("supervisor_name"), // named at accept — the CONTINUATION record
    qaName: text("qa_name"), // named at accept — the CONTINUATION record
    acceptedAt: timestamp("accepted_at"),
    addedAt: timestamp("added_at").defaultNow().notNull(),
  },
  (table) => ({
    sessionIdIdx: index("changeover_operators_session_id_idx").on(table.sessionId),
    operatorIdIdx: index("changeover_operators_operator_id_idx").on(table.operatorId),
    sessionOperatorUq: uniqueIndex("changeover_operators_session_operator_uq").on(table.sessionId, table.operatorId),
  })
);

// Module: changeover splice-workflow lock. The operator-side Splicing screen
// locks a changeover after RETRY_LIMIT failed scans on one step of a splice
// (feeder/old-spool/new-spool/lot/confirm). The lock is written here so it
// survives logout/login and page reload — it used to be pure client state, so
// re-logging in simply cleared it and the supervisor/QA override was bypassed.
// One row per session. Cleared by a successful override (unlocks the failed
// step) or by a successfully saved splice (resets every step). Mirrors the
// client's retryCounts so a reload cannot silently lower a strike count.
export const splicingLockStateTable = pgTable("splicing_lock_state", {
  sessionId: integer("session_id")
    .primaryKey()
    .references(() => sessionsTable.id, { onDelete: "cascade" }),
  locked: boolean("locked").notNull().default(false),
  step: text("step"), // RetryKey of the step that locked
  code: text("code"), // e.g. MAX_RETRY_EXCEEDED / the failure code
  message: text("message"),
  feederNumber: text("feeder_number"),
  retryCounts: jsonb("retry_counts").notNull().default({}),
  lockedAt: timestamp("locked_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertSessionSchema = createInsertSchema(sessionsTable).omit({ id: true }).extend({
  createdAt: z.date().optional(),
  startTime: z.date().optional(),
});
export const insertScanRecordSchema = createInsertSchema(scanRecordsTable).omit({ id: true }).extend({
  scannedAt: z.date().optional(),
});
export const insertSpliceRecordSchema = createInsertSchema(spliceRecordsTable).omit({ id: true }).extend({
  splicedAt: z.date().optional(),
});
export const insertChangeoverSessionSchema = createInsertSchema(changeoverSessionsTable).omit({ id: true }).extend({
  startedAt: z.date().optional(),
  createdAt: z.date().optional(),
});
export const insertFeederScanSchema = createInsertSchema(feederScansTable).omit({ id: true }).extend({
  scannedAt: z.date().optional(),
});

export type Session = typeof sessionsTable.$inferSelect;
export type InsertSession = z.infer<typeof insertSessionSchema>;
export type ScanRecord = typeof scanRecordsTable.$inferSelect;
export type InsertScanRecord = z.infer<typeof insertScanRecordSchema>;
export type SpliceRecord = typeof spliceRecordsTable.$inferSelect;
export type InsertSpliceRecord = z.infer<typeof insertSpliceRecordSchema>;
export type ChangeoverSession = typeof changeoverSessionsTable.$inferSelect;
export type InsertChangeoverSession = z.infer<typeof insertChangeoverSessionSchema>;
export type FeederScan = typeof feederScansTable.$inferSelect;
export type InsertFeederScan = z.infer<typeof insertFeederScanSchema>;
export const insertSessionHandoverSchema = createInsertSchema(sessionHandoversTable).omit({ id: true }).extend({
  initiatedAt: z.date().optional(),
});
export type SessionHandover = typeof sessionHandoversTable.$inferSelect;
export type InsertSessionHandover = z.infer<typeof insertSessionHandoverSchema>;
export type ChangeoverOperator = typeof changeoverOperatorsTable.$inferSelect;
export type InsertChangeoverOperator = typeof changeoverOperatorsTable.$inferInsert;
