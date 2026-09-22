import { pgTable, uuid, integer, text, timestamp, index, boolean, customType } from "drizzle-orm/pg-core";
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
    // QA's full write-up: the nature of the deviation and what actually changed. Separate from
    // qa_remarks, which is the short note that rides along with the approve/reject decision.
    qaDetail: text("qa_detail"),
    // Whether this deviation is printed in the changeover report. FALSE keeps it on the server
    // only — the record survives, it simply does not appear in the PDF or the XLSX. Defaults
    // TRUE so nothing existing silently disappears from a report.
    includeInReport: boolean("include_in_report").notNull().default(true),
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

// Postgres `bytea`. Drizzle has no first-class bytea; `pg` returns a Buffer for the column with
// no conversion either way, so the driver type is Buffer too.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// The deviation paperwork: a scan or photo of the signed deviation, stored with the record it
// belongs to. Kept in the database rather than on disk on purpose — the client's tree is locked
// to root:smt-app and a photo directory would need a permission carve-out, and anything on disk
// is left behind by a database restore. Here it travels with the record and the backup.
//
// Images are re-encoded to WebP on upload (see routes/deviations.ts) so a phone photo costs a
// fraction of its original bytes. `originalMimeType`/`originalSizeBytes` are kept so it is
// visible what was uploaded before conversion.
export const deviationAttachmentsTable = pgTable(
  "deviation_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    deviationId: uuid("deviation_id")
      .notNull()
      .references(() => componentDeviationsTable.id, { onDelete: "cascade" }),

    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    data: bytea("data").notNull(),

    originalMimeType: text("original_mime_type"),
    originalSizeBytes: integer("original_size_bytes"),

    uploadedBy: uuid("uploaded_by").references(() => usersTable.id),
    uploadedByName: text("uploaded_by_name"),
    uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
  },
  (table) => ({
    deviationIdx: index("deviation_attachments_deviation_idx").on(table.deviationId),
  })
);

export type DeviationAttachment = typeof deviationAttachmentsTable.$inferSelect;
