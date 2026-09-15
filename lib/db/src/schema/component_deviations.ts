import { pgTable, uuid, integer, text, timestamp, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { sessionsTable } from "./sessions";
import { usersTable } from "./users";

// Deviation component: the BOM specifies one part and a different one is used, under an
// approved deviation. Raised per feeder scan, not per changeover — the operator hits the
// substitution at one feeder and keeps feeding. The changeover cannot CLOSE while any
// deviation on it is still pending.
//
// Deliberately separate from the existing BOM-verification bypass (an approval to skip BOM
// verification for a whole changeover) and from qa_rejections (a QA refusing a scan). This
// records a substitution the operator intends to make, with its own approval.
//
// qa_status: 'pending' | 'approved' | 'rejected'. Rejection does not delete the row — the
// history of what was asked for and refused is the point.
export const componentDeviationsTable = pgTable(
  "component_deviations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessionsTable.id, { onDelete: "cascade" }),
    feederNumber: text("feeder_number").notNull(),
    // The BOM row the deviation substitutes for, when it resolves to one.
    bomItemId: integer("bom_item_id"),

    // What the BOM calls for vs what is actually being used.
    standardComponent: text("standard_component"),
    deviationComponent: text("deviation_component").notNull(),

    reason: text("reason").notNull(),
    remarks: text("remarks"),
    // An existing deviation/reference number from the shop's own paperwork, where one exists.
    referenceNumber: text("reference_number"),

    raisedBy: uuid("raised_by").references(() => usersTable.id),
    raisedByName: text("raised_by_name"),
    raisedAt: timestamp("raised_at").defaultNow().notNull(),

    qaStatus: text("qa_status").notNull().default("pending"),
    qaApproverId: uuid("qa_approver_id").references(() => usersTable.id),
    qaApproverName: text("qa_approver_name"),
    qaApprovedAt: timestamp("qa_approved_at"),
    qaRemarks: text("qa_remarks"),
  },
  (table) => ({
    sessionIdx: index("component_deviations_session_idx").on(table.sessionId),
    qaStatusIdx: index("component_deviations_qa_status_idx").on(table.qaStatus),
  })
);

export const insertComponentDeviationSchema = createInsertSchema(componentDeviationsTable).omit({
  id: true,
  raisedAt: true,
});

export type ComponentDeviation = typeof componentDeviationsTable.$inferSelect;
export type InsertComponentDeviation = z.infer<typeof insertComponentDeviationSchema>;
