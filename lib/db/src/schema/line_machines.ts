import { pgTable, serial, integer, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { approversTable } from "./approvers";
import { masterListsTable } from "./master_lists";

// Line → Machine. Replaces the implicit relationship the shop floor used to carry in
// people's heads: lines live in `approvers` (category='line') and machines in
// `master_lists` (category='machine'), two flat lists with nothing joining them, so any
// machine could be paired with any line during changeover.
//
// UNIQUE(machine_id) encodes the approved model — a machine belongs to ONE line, and a
// program belongs to a machine, so "which programs may this line run" is answered by
// walking line → machines → programs. Moving a machine between lines is an UPDATE, not a
// second row. If a machine ever genuinely has to sit on two lines, drop that unique index
// and the composite one below keeps duplicate (line, machine) pairs out.
export const lineMachinesTable = pgTable(
  "line_machines",
  {
    id: serial("id").primaryKey(),
    lineId: integer("line_id")
      .notNull()
      .references(() => approversTable.id, { onDelete: "cascade" }),
    machineId: integer("machine_id")
      .notNull()
      .references(() => masterListsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    machineUq: uniqueIndex("line_machines_machine_uq").on(table.machineId),
    lineMachineUq: uniqueIndex("line_machines_line_machine_uq").on(table.lineId, table.machineId),
    lineIdx: index("line_machines_line_idx").on(table.lineId),
  })
);

export type LineMachine = typeof lineMachinesTable.$inferSelect;
