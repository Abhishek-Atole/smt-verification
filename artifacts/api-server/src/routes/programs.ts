import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { programsTable, masterListsTable, lineMachinesTable } from "@workspace/db/schema";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";

const router: IRouter = Router();

router.use(attachActor);

// Machine programs. The programs table has existed in the schema all along but nothing ever
// read it — no route imported it, no endpoint served it, no screen listed it — so this is
// the first thing that gives it meaning.
//
// A program belongs to ONE machine (programs.machine_id → master_lists.id), and a machine
// belongs to one line, which is what makes "line → machine → program" answerable: pick the
// line, see only its machines, pick a machine, see only its programs. A program with no
// machine set is not offered anywhere — it is unassigned, not misassigned, and the
// changeover screen filters it out rather than guessing.

const programInput = z.object({
  programName: z.string().trim().min(1, "programName is required").max(200),
  machineId: z.number().int().positive().nullable().optional(),
  stage: z.string().trim().min(1).max(100).optional(),
  version: z.string().trim().min(1).max(50).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});

const programPatch = programInput.partial();

async function assertMachineExists(machineId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: masterListsTable.id })
    .from(masterListsTable)
    .where(and(eq(masterListsTable.id, machineId), eq(masterListsTable.category, "machine")));
  return Boolean(row);
}

// Filtered by machine (and optionally by line, which resolves to that line's machines) so
// the changeover screen can ask a narrow question instead of pulling everything and
// filtering client-side.
router.get("/programs", async (req: AuthRequest, res: Response) => {
  // An OMITTED filter is null, meaning "no filter". A PRESENT one must be a positive integer.
  // These were coerced with Number() and then guarded by Number.isInteger, so `?machineId=abc`
  // became NaN, failed the guard, and silently dropped BOTH filters — returning every machine's
  // programs, which is exactly the cross-line leak this endpoint exists to prevent. Fail loud.
  for (const [name, value] of [["machineId", req.query.machineId], ["lineId", req.query.lineId]] as const) {
    if (value === undefined) continue;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      res.status(400).json({ error: `${name} must be a positive integer` });
      return;
    }
  }
  const machineId = req.query.machineId === undefined ? null : Number(req.query.machineId);
  const lineId = req.query.lineId === undefined ? null : Number(req.query.lineId);

  const conditions = [isNull(programsTable.deletedAt)];

  if (Number.isInteger(lineId) && lineId! > 0) {
    const rows = await db
      .select({ machineId: lineMachinesTable.machineId })
      .from(lineMachinesTable)
      .where(eq(lineMachinesTable.lineId, lineId!));
    const machineIds = rows.map((r) => r.machineId);
    // A line with no machines has no programs — returning everything would be the exact
    // cross-line leak this feature exists to prevent.
    if (machineIds.length === 0) {
      res.json({ programs: [] });
      return;
    }
    conditions.push(inArray(programsTable.machineId, machineIds));
  } else if (Number.isInteger(machineId) && machineId! > 0) {
    conditions.push(eq(programsTable.machineId, machineId!));
  }

  const programs = await db
    .select({
      id: programsTable.id,
      programName: programsTable.programName,
      stage: programsTable.stage,
      version: programsTable.version,
      machineId: programsTable.machineId,
      status: programsTable.status,
      createdAt: programsTable.createdAt,
    })
    .from(programsTable)
    .where(and(...conditions))
    .orderBy(asc(programsTable.programName));

  res.json({ programs });
});

router.post("/programs", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res: Response) => {
  const parsed = programInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid program" });
    return;
  }
  const { programName, machineId, stage, version, status } = parsed.data;

  if (machineId != null && !(await assertMachineExists(machineId))) {
    res.status(400).json({ error: "Unknown machine" });
    return;
  }

  const [program] = await db
    .insert(programsTable)
    .values({
      programName,
      // `stage` is NOT NULL with no default in the existing schema and nothing ever
      // populated it, so it defaults rather than demanding a value the UI has no domain
      // for. Confirm the real stage vocabulary before this is relied on.
      stage: stage ?? "production",
      version: version ?? "1.0",
      machineId: machineId ?? null,
      status: status ?? "active",
      createdBy: req.actor?.id ?? null,
    })
    .returning();

  await auditLog({
    event: "PROGRAM_CREATED",
    operatorId: req.actor?.id,
    detail: `program=${programName} machine=${machineId ?? "unassigned"}`,
    ip: req.ip,
  });

  res.status(201).json({ program });
});

router.patch("/programs/:id", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const parsed = programPatch.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid program" });
    return;
  }
  const patch = parsed.data;

  if (patch.machineId != null && !(await assertMachineExists(patch.machineId))) {
    res.status(400).json({ error: "Unknown machine" });
    return;
  }

  const [existing] = await db
    .select()
    .from(programsTable)
    .where(and(eq(programsTable.id, id), isNull(programsTable.deletedAt)));
  if (!existing) {
    res.status(404).json({ error: "Program not found" });
    return;
  }

  const [program] = await db
    .update(programsTable)
    .set({
      ...(patch.programName !== undefined ? { programName: patch.programName } : {}),
      ...(patch.machineId !== undefined ? { machineId: patch.machineId } : {}),
      ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
      ...(patch.version !== undefined ? { version: patch.version } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedBy: req.actor?.id ?? null,
      updatedAt: new Date(),
    })
    .where(eq(programsTable.id, id))
    .returning();

  await auditLog({
    event: "PROGRAM_UPDATED",
    operatorId: req.actor?.id,
    detail: `program=${existing.programName} -> ${program.programName} machine=${program.machineId ?? "unassigned"}`,
    ip: req.ip,
  });

  res.json({ program });
});

// Soft delete: sessions reference a program, so the row has to survive for the reports that
// name it. Hidden from every listing via deleted_at.
router.delete("/programs/:id", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);

  const [existing] = await db
    .select()
    .from(programsTable)
    .where(and(eq(programsTable.id, id), isNull(programsTable.deletedAt)));
  if (!existing) {
    res.status(404).json({ error: "Program not found" });
    return;
  }

  await db
    .update(programsTable)
    .set({ deletedAt: new Date(), deletedBy: req.actor?.id ?? null })
    .where(eq(programsTable.id, id));

  await auditLog({
    event: "PROGRAM_DELETED",
    operatorId: req.actor?.id,
    detail: `program=${existing.programName}`,
    ip: req.ip,
  });

  res.json({ success: true, id });
});

export default router;
