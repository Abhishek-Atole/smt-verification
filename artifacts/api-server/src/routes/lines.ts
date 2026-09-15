import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { approversTable, masterListsTable, lineMachinesTable } from "@workspace/db/schema";
import { and, asc, eq, inArray } from "drizzle-orm";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";

const router: IRouter = Router();

router.use(attachActor);

// Line → Machine. Lines come from the approver roster (category='line') and machines from
// the shared master list (category='machine') — two flat lists that had nothing joining
// them, so any machine could be paired with any line during a changeover. This is that
// join, and it is what makes line selection the primary filter: pick a line, and the
// machine list narrows to the machines actually configured on it.
//
// Read is open to any authenticated role — the New Changeover screen runs on an operator's
// login and needs the mapping to filter its dropdowns. Writes mirror the /api/masters
// convention (qa | supervisor | admin).

interface LineWithMachines {
  id: number;
  name: string;
  machines: { id: number; value: string }[];
}

router.get("/lines", async (_req: AuthRequest, res: Response) => {
  const [lines, machines, mappings] = await Promise.all([
    db.select({ id: approversTable.id, name: approversTable.name })
      .from(approversTable)
      .where(eq(approversTable.category, "line"))
      .orderBy(asc(approversTable.name)),
    db.select({ id: masterListsTable.id, value: masterListsTable.value })
      .from(masterListsTable)
      .where(eq(masterListsTable.category, "machine"))
      .orderBy(asc(masterListsTable.value)),
    db.select({ lineId: lineMachinesTable.lineId, machineId: lineMachinesTable.machineId })
      .from(lineMachinesTable),
  ]);

  const machineById = new Map(machines.map((m) => [m.id, m]));
  const byLine = new Map<number, { id: number; value: string }[]>();
  for (const m of mappings) {
    const machine = machineById.get(m.machineId);
    if (!machine) continue; // machine since deleted from the master list
    if (!byLine.has(m.lineId)) byLine.set(m.lineId, []);
    byLine.get(m.lineId)!.push(machine);
  }

  const payload: LineWithMachines[] = lines.map((l) => ({
    id: l.id,
    name: l.name,
    machines: byLine.get(l.id) ?? [],
  }));

  res.json({ lines: payload, unassignedMachines: machines.filter((m) => !mappings.some((x) => x.machineId === m.id)) });
});

// Replace a line's machine set wholesale. A machine belongs to exactly ONE line
// (line_machines_machine_uq), so assigning one that currently sits elsewhere MOVES it
// rather than failing on the unique index — which is what the shop floor means by dragging
// a machine onto a different line.
router.put(
  "/lines/:lineId/machines",
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res: Response) => {
    const lineId = Number(req.params.lineId);
    if (!Number.isInteger(lineId) || lineId <= 0) {
      res.status(400).json({ error: "Invalid lineId" });
      return;
    }

    const raw = (req.body as { machineIds?: unknown }).machineIds;
    if (!Array.isArray(raw)) {
      res.status(400).json({ error: "machineIds must be an array" });
      return;
    }
    const machineIds = Array.from(new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)));

    const [line] = await db
      .select({ id: approversTable.id, name: approversTable.name })
      .from(approversTable)
      .where(and(eq(approversTable.id, lineId), eq(approversTable.category, "line")));
    if (!line) {
      res.status(404).json({ error: "Line not found" });
      return;
    }

    if (machineIds.length > 0) {
      const known = await db
        .select({ id: masterListsTable.id })
        .from(masterListsTable)
        .where(and(eq(masterListsTable.category, "machine"), inArray(masterListsTable.id, machineIds)));
      const knownIds = new Set(known.map((k) => k.id));
      const unknown = machineIds.filter((id) => !knownIds.has(id));
      if (unknown.length > 0) {
        res.status(400).json({ error: `Unknown machine id(s): ${unknown.join(", ")}` });
        return;
      }
    }

    const before = await db
      .select({ machineId: lineMachinesTable.machineId })
      .from(lineMachinesTable)
      .where(eq(lineMachinesTable.lineId, lineId));

    await db.transaction(async (tx) => {
      // Clear this line, then claim the requested machines from wherever they were — the
      // delete here and the one below together are what make it a move, not a duplicate.
      await tx.delete(lineMachinesTable).where(eq(lineMachinesTable.lineId, lineId));
      for (const machineId of machineIds) {
        await tx.delete(lineMachinesTable).where(eq(lineMachinesTable.machineId, machineId));
        await tx.insert(lineMachinesTable).values({ lineId, machineId });
      }
    });

    // Same chained-audit helper the other configuration changes use
    // (SECURITY_SETTINGS_UPDATED / REPORT_OUTPUT_SETTINGS_UPDATED). before/after are both
    // in the detail so a mis-assignment can be traced back to what it replaced.
    await auditLog({
      event: "LINE_MACHINES_UPDATED",
      operatorId: req.actor!.id,
      detail: `line=${line.name} machines=[${before.map((b) => b.machineId).join(",")}] -> [${machineIds.join(",")}]`,
      ip: req.ip,
    });

    res.json({ lineId, machineIds });
  }
);

export default router;
