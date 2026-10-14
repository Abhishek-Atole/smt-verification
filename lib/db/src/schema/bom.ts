import { pgTable, serial, text, integer, timestamp, index, boolean, numeric } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const bomsTable = pgTable("boms", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  version: text("version"),
  product: text("product"),
  customer: text("customer"),
  // Module 5: number of cavities per panel. Required (min 1) at the API layer;
  // DEFAULT 1 backfills pre-existing rows. Reused in output/OEE calc (Module 3.2).
  cavityCount: integer("cavity_count").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  // Feature 1 (BOM re-import). Nullable on purpose: every BOM that predates this has none, and a
  // created_at default would claim someone last touched it when it was made. NULL reads as "never
  // re-imported since this column existed", which is the truth.
  updatedAt: timestamp("updated_at"),
  // Bumped in place by a re-import, which replaces the line items while keeping the BOM's identity
  // (id, name, project, created date). Deliberately separate from revision_label below, which
  // belongs to the new-row revision lineage (parent_bom_id / is_latest).
  revisionNumber: integer("revision_number").notNull().default(1),
  createdBy: text("created_by"),
  deletedAt: timestamp("deleted_at"),
  deletedBy: text("deleted_by"),
  // Revision tracking
  revisionLabel: text("revision_label"), // e.g., 'Rev A', 'Rev B'
  parentBomId: integer("parent_bom_id"),
  revisionNotes: text("revision_notes"),
  isLatest: boolean("is_latest").default(true),
  // Revision lifecycle: 'active' (usable) | 'locked' | 'hold'. Anything != active is blocked.
  status: text("status").default("active"),
  // Which line and machine this BOM is run on. Tagging the BOM — rather than choosing line and
  // machine independently at changeover — is what stops the two disagreeing with the BOM being
  // run. Nullable on purpose: every BOM that existed before this has neither, and must keep
  // working; an untagged BOM simply falls back to choosing them by hand.
  lineId: integer("line_id"),
  machineId: integer("machine_id"),
});

export const bomItemsTable = pgTable(
  "bom_items",
  {
    id: serial("id").primaryKey(),
    bomId: integer("bom_id")
      .notNull()
      .references(() => bomsTable.id, { onDelete: "cascade" }),
    // Core 12 fields
    srNo: text("sr_no"),
    feederNumber: text("feeder_number").notNull(),
    ucalIntPn: text("ucal_int_pn"),
    quantity: numeric("quantity", { precision: 12, scale: 2 }).notNull(),
    reference: text("reference"),
    description: text("description"),
    package: text("package"),
    make1: text("make_1"),
    mpn1: text("mpn_1"),
    make2: text("make_2"),
    mpn2: text("mpn_2"),
    make3: text("make_3"),
    mpn3: text("mpn_3"),
    // Additional alternate manufacturers (make4/mpn4 … make8/mpn8)
    make4: text("make_4"),
    mpn4: text("mpn_4"),
    make5: text("make_5"),
    mpn5: text("mpn_5"),
    make6: text("make_6"),
    mpn6: text("mpn_6"),
    make7: text("make_7"),
    mpn7: text("mpn_7"),
    make8: text("make_8"),
    mpn8: text("mpn_8"),
    remarks: text("remarks"),
    action: text("action"),
    // Legacy
    itemName: text("item_name"),
    rdeplyPartNo: text("rdeply_part_no"),
    referenceDesignator: text("reference_designator"),
    requiredQty: text("required_qty"),
    referenceLocation: text("reference_location"),
    internalPartNumber: text("internal_part_number"),
    values: text("values"),
    packageDescription: text("package_description"),
    dnpParts: boolean("dnp_parts").default(false),
    supplier1: text("supplier_1"),
    partNo1: text("part_no_1"),
    supplier2: text("supplier_2"),
    partNo2: text("part_no_2"),
    supplier3: text("supplier_3"),
    partNo3: text("part_no_3"),
    partNumber: text("part_number"),
    feederId: integer("feeder_id"),
    componentId: integer("component_id"),
    mpn: text("mpn"),
    manufacturer: text("manufacturer"),
    packageSize: text("package_size"),
    expectedMpn: text("expected_mpn"),
    location: text("location"),
    leadTime: integer("lead_time"),
    cost: numeric("cost", { precision: 10, scale: 4 }),
    isAlternate: boolean("is_alternate").default(false),
    parentItemId: integer("parent_item_id") as any,
    internalId: text("internal_id"),
    isDeleted: boolean("is_deleted").default(false),
    deletedAt: timestamp("deleted_at"),
    deletedBy: text("deleted_by"),
  } as any,
  (table: any) => ({
    bomIdIdx: index("bom_items_bom_id_idx").on(table.bomId),
    parentItemIdx: index("bom_items_parent_item_id_idx").on(table.parentItemId),
    isDeletedIdx: index("bom_items_is_deleted_idx").on(table.isDeleted),
  })
) as any;

export const insertBomSchema = createInsertSchema(bomsTable).omit({ id: true }).extend({
  createdAt: z.date().optional(),
});
export const insertBomItemSchema = createInsertSchema(bomItemsTable).omit({ id: true });

export type Bom = typeof bomsTable.$inferSelect;
export type InsertBom = z.infer<typeof insertBomSchema>;
export type BomItem = typeof bomItemsTable.$inferSelect;
export type InsertBomItem = z.infer<typeof insertBomItemSchema>;
