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
// The two gates are independent and structurally identical, so they share one reader/writer.
// `loadingQaRequired` gates the LOADING check; `splicingQaRequired` gates splicing. Both default
// TRUE: a missing row or a NULL column must read as REQUIRED, never as "gate off".
export type QaGate = "loadingQaRequired" | "splicingQaRequired";

export async function getQaRequired(gate: QaGate): Promise<boolean> {
  const [row] = await db
    .select()
    .from(verificationSettingsTable)
    .where(eq(verificationSettingsTable.id, true));
  return row ? row[gate] : true;
}

/**
 * Flip one gate. Shared by the operator-facing PATCH below and the admin-portal one
 * (`/api/admin/verification-settings`), which authenticate differently — the admin portal
 * carries its own cookie, so it cannot use the attachActor route. One implementation, two
 * doors.
 */
export async function setQaRequired(
  gate: QaGate,
  required: boolean,
  actorName: string | undefined,
): Promise<{ before: boolean; after: boolean }> {
  const before = await getQaRequired(gate);

  // Only the named gate is written; the other column keeps its value (or takes its default).
  const patch = { [gate]: required, updatedBy: actorName ?? null, updatedAt: new Date() };

  await db
    .insert(verificationSettingsTable)
    .values({ id: true, ...patch })
    .onConflictDoUpdate({ target: verificationSettingsTable.id, set: patch });

  return { before, after: required };
}

// Kept as named helpers because the admin portal imports them by name.
export const getSplicingQaRequired = () => getQaRequired("splicingQaRequired");
export const setSplicingQaRequired = (required: boolean, actorName: string | undefined) =>
  setQaRequired("splicingQaRequired", required, actorName);

// Readable by ANY authenticated role: the operator's Splicing screen needs to know whether
// it is about to be gated before it submits, not after the server answers. Both gates are
// returned — the loading one decides where a completed load lands.
router.get("/verification-settings", async (_req: AuthRequest, res: Response) => {
  res.json({
    settings: {
      loadingQaRequired: await getQaRequired("loadingQaRequired"),
      splicingQaRequired: await getQaRequired("splicingQaRequired"),
    },
  });
});

// Either gate, or both. A partial body is deliberate: the two are independent, so flipping one
// must not silently rewrite the other.
const patchInput = z
  .object({ loadingQaRequired: z.boolean().optional(), splicingQaRequired: z.boolean().optional() })
  .refine((v) => v.loadingQaRequired !== undefined || v.splicingQaRequired !== undefined, {
    message: "Provide loadingQaRequired, splicingQaRequired, or both",
  });

// Admin only. A quality gate is not something a supervisor switches off mid-shift.
router.patch("/verification-settings", requireRole("admin"), async (req: AuthRequest, res: Response) => {
  const parsed = patchInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "loadingQaRequired / splicingQaRequired must be booleans" });
    return;
  }

  const changes: string[] = [];
  for (const gate of ["loadingQaRequired", "splicingQaRequired"] as const) {
    const next = parsed.data[gate];
    if (next === undefined) continue;
    const { before } = await setQaRequired(gate, next, req.actor?.name);
    changes.push(`${gate} ${before} -> ${next}`);
  }

  await auditLog({
    event: "QA_VERIFICATION_SETTINGS_UPDATED",
    operatorId: req.actor?.id,
    detail: changes.join("; "),
    ip: req.ip,
  });

  res.json({
    settings: {
      loadingQaRequired: await getQaRequired("loadingQaRequired"),
      splicingQaRequired: await getQaRequired("splicingQaRequired"),
    },
  });
});

export default router;
