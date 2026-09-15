import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { verificationSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";

const router: IRouter = Router();

router.use(attachActor);

// Admin-controlled 200% QA verification gate. Single-row config, same shape as
// report_output_settings / security_settings.
//
// ON (the default, and what every session created before this existed runs under):
// submitting splicing sends the changeover to the QA 200% queue. OFF: the splices are
// auto-approved at submission instead — the step is satisfied without a QA officer, and
// the session records splicing_qa_mode='auto' so a report can never mistake an
// auto-accepted changeover for a QA-verified one.
//
// The value is READ at submission and SNAPSHOTTED onto the session, so flipping this never
// changes a changeover already sitting in the QA queue.
//
// The default matters: a missing row, or a NULL column, reads as REQUIRED. Turning a quality
// gate off must be a deliberate act, never the consequence of a missing config.
export async function getSplicingQaRequired(): Promise<boolean> {
  const [row] = await db
    .select({ required: verificationSettingsTable.splicingQaRequired })
    .from(verificationSettingsTable)
    .where(eq(verificationSettingsTable.id, true));
  return row?.required ?? true;
}

/**
 * Flip the gate. Shared by the operator-facing PATCH below and the admin-portal one
 * (`/api/admin/verification-settings`), which authenticate differently — the admin portal
 * carries its own cookie, so it cannot use the attachActor route. One implementation, two
 * doors.
 */
export async function setSplicingQaRequired(
  required: boolean,
  actorName: string | undefined,
): Promise<{ before: boolean; after: boolean }> {
  const before = await getSplicingQaRequired();

  await db
    .insert(verificationSettingsTable)
    .values({ id: true, splicingQaRequired: required, updatedBy: actorName ?? null, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: verificationSettingsTable.id,
      set: { splicingQaRequired: required, updatedBy: actorName ?? null, updatedAt: new Date() },
    });

  return { before, after: required };
}

// Readable by ANY authenticated role: the operator's Splicing screen needs to know whether
// it is about to be gated before it submits, not after the server answers.
router.get("/verification-settings", async (_req: AuthRequest, res: Response) => {
  res.json({ settings: { splicingQaRequired: await getSplicingQaRequired() } });
});

const patchInput = z.object({ splicingQaRequired: z.boolean() });

// Admin only. A quality gate is not something a supervisor switches off mid-shift.
router.patch("/verification-settings", requireRole("admin"), async (req: AuthRequest, res: Response) => {
  const parsed = patchInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "splicingQaRequired must be a boolean" });
    return;
  }

  const before = await getSplicingQaRequired();
  const after = parsed.data.splicingQaRequired;

  await setSplicingQaRequired(after, req.actor?.name);

  await auditLog({
    event: "QA_VERIFICATION_SETTINGS_UPDATED",
    operatorId: req.actor?.id,
    detail: `splicingQaRequired ${before} -> ${after}`,
    ip: req.ip,
  });

  res.json({ settings: { splicingQaRequired: after } });
});

export default router;
