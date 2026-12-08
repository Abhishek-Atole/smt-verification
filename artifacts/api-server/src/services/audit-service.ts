import { db } from "@workspace/db";
import { auditLogsTable, InsertAuditLog } from "@workspace/db/schema";
import { eq, and, gte, lte } from "drizzle-orm";
import { auditDomainEvent } from "../lib/auditLogger";

export class AuditService {
  /**
   * Record an audit log entry. Delegates to the chained writer so every audit
   * row — including ones written by this generic endpoint — joins the HMAC
   * chain. Throws when the write fails: the caller (routes/audit.ts) surfaces
   * that as a 500 rather than acknowledging an audit row that never landed.
   */
  static async recordAuditLog(data: InsertAuditLog) {
    const row = await auditDomainEvent({
      entityType: data.entityType,
      entityId: data.entityId,
      action: data.action,
      oldValue: data.oldValue ?? null,
      newValue: data.newValue ?? null,
      changedBy: data.changedBy ?? null,
      actorRole: data.actorRole ?? null,
      description: data.description ?? null,
    });
    if (!row) throw new Error("audit write failed");
    return row;
  }

  /**
   * Get audit logs for a specific entity
   */
  static async getAuditLogsForEntity(entityType: string, entityId: string) {
    const logs = await db
      .select()
      .from(auditLogsTable)
      .where(
        and(
          eq(auditLogsTable.entityType, entityType),
          eq(auditLogsTable.entityId, entityId)
        )
      )
      .orderBy(auditLogsTable.createdAt);

    return logs;
  }

  /**
   * Get audit logs for a specific action type
   */
  static async getAuditLogsByAction(action: string, limit: number = 100) {
    const logs = await db
      .select()
      .from(auditLogsTable)
      .where(eq(auditLogsTable.action, action))
      .limit(limit)
      .orderBy(auditLogsTable.createdAt);

    return logs;
  }

  /**
   * Get audit logs by user
   */
  static async getAuditLogsByUser(userId: string, limit: number = 100) {
    const logs = await db
      .select()
      .from(auditLogsTable)
      .where(eq(auditLogsTable.changedBy, userId))
      .limit(limit)
      .orderBy(auditLogsTable.createdAt);

    return logs;
  }

  /**
   * Get audit logs within a date range
   */
  static async getAuditLogsByDateRange(
    startDate: Date,
    endDate: Date,
    limit: number = 1000
  ) {
    const logs = await db
      .select()
      .from(auditLogsTable)
      .where(
        and(
          gte(auditLogsTable.createdAt, startDate),
          lte(auditLogsTable.createdAt, endDate)
        )
      )
      .limit(limit)
      .orderBy(auditLogsTable.createdAt);

    return logs;
  }

  /**
   * Get change history for an entity
   */
  static async getChangeHistory(entityType: string, entityId: string) {
    const logs = await db
      .select()
      .from(auditLogsTable)
      .where(
        and(
          eq(auditLogsTable.entityType, entityType),
          eq(auditLogsTable.entityId, entityId)
        )
      )
      .orderBy(auditLogsTable.createdAt);

    const history = logs.map((log) => ({
      timestamp: log.createdAt,
      action: log.action,
      oldValue: log.oldValue ? JSON.parse(log.oldValue) : null,
      newValue: log.newValue ? JSON.parse(log.newValue) : null,
      changedBy: log.changedBy,
      description: log.description,
    }));

    return history;
  }

  /**
   * Get all entity changes with before/after comparison
   */
  static async getEntityDiff(
    entityType: string,
    entityId: string
  ): Promise<Array<{ action: string; timestamp: Date; before: any; after: any; changedBy: string | null }>> {
    const logs = await this.getAuditLogsForEntity(entityType, entityId);

    return logs.map((log) => ({
      action: log.action,
      timestamp: log.createdAt,
      before: log.oldValue ? JSON.parse(log.oldValue) : null,
      after: log.newValue ? JSON.parse(log.newValue) : null,
      changedBy: log.changedBy,
    }));
  }
}
