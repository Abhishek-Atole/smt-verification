import { db } from "@workspace/db";
import { notificationsTable, changeoverOperatorsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { logger } from "./logger";

export type NotificationType = "success" | "info" | "warning" | "error";

// Module 14 — a notification may be scoped to a single role (targetRole), a
// single user (targetUserId), or neither (global). Read visibility is resolved
// in GET /api/notifications, not here. eventClass classifies the row for the UI;
// relatedEntity* / createdByUserId are stable machine keys (createdBy stays
// human-readable for display).
export interface NotificationInput {
  type: NotificationType;
  message: string;
  detail?: string;
  entityId?: string;
  createdBy?: string;
  eventClass?: string;
  targetRole?: string;
  targetUserId?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  createdByUserId?: string;
}

// Cross-dashboard notification feed. One row per notable event; dashboards poll
// GET /api/notifications?since=<iso> and toast new rows. Best-effort — a feed
// insert must never break the request path (mirrors auditLog's discipline).
export async function pushNotification(input: NotificationInput): Promise<void> {
  try {
    await db.insert(notificationsTable).values({
      type: input.type,
      message: input.message,
      detail: input.detail ?? null,
      entityId: input.entityId ?? null,
      createdBy: input.createdBy ?? null,
      eventClass: input.eventClass ?? null,
      targetRole: input.targetRole ?? null,
      targetUserId: input.targetUserId ?? null,
      relatedEntityType: input.relatedEntityType ?? null,
      relatedEntityId: input.relatedEntityId ?? null,
      createdByUserId: input.createdByUserId ?? null,
    });
  } catch (err) {
    logger.warn({ err }, "notification insert failed");
  }
}

/**
 * Notify the operators who actually ran a changeover, and only them.
 *
 * WHY THIS EXISTS. QA results used to be sent with `targetRole: "operator"` and no
 * `targetUserId`. Visibility is resolved by `visibilityFilter` in
 * routes/notifications.ts, which ORs `eq(targetRole, role)` — so that reached EVERY
 * operator, and one person's rejection was shown to the whole floor.
 *
 * Ownership is the same accepted `changeover_operators` row the session list uses
 * (sessions.ts:989), not `sessions.operator_name`, which is a display name. A
 * handed-over changeover has two accepted operators, and both hear about it.
 *
 * THE FALLBACK IS DELIBERATE. Sessions that predate the ownership table — 5 of 46
 * in dev — have no accepted operator at all. Targeting only the owner would notify
 * nobody for those and silently swallow the result, which is worse than the
 * broadcast it replaced. So an unowned session still goes out to the operator role,
 * and the narrowing applies wherever ownership is actually known.
 */
export async function notifySessionOperators(
  sessionId: number | string,
  input: Omit<NotificationInput, "targetRole" | "targetUserId">,
): Promise<void> {
  const numericId = Number(sessionId);
  if (!Number.isFinite(numericId)) {
    await pushNotification({ ...input, targetRole: "operator" });
    return;
  }

  try {
    const owners = await db
      .select({ userId: changeoverOperatorsTable.operatorId })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, numericId),
          eq(changeoverOperatorsTable.status, "accepted"),
        ),
      );

    if (owners.length === 0) {
      await pushNotification({ ...input, targetRole: "operator" });
      return;
    }

    await Promise.all(
      owners.map((o) => pushNotification({ ...input, targetUserId: o.userId })),
    );
  } catch (err) {
    logger.warn({ err }, "owner-targeted notification failed; falling back to role");
    await pushNotification({ ...input, targetRole: "operator" });
  }
}
