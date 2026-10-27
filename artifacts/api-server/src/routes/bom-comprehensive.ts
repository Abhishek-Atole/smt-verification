// artifacts/api-server/src/routes/bom-comprehensive.ts
// Comprehensive BOM management endpoints with revisions, trash, and full 12-field support

import express, { Router } from "express";
import { db } from "@workspace/db";
import { bomsTable, bomItemsTable } from "@workspace/db/schema";
import { eq, and, not, isNull, count, sql } from "drizzle-orm";
import { z } from "zod/v4";
import { logger } from "../lib/logger";
import { attachActor, requireRole, requireAuth, type AuthRequest } from "../middleware/auth";
import { bomCache, invalidatePrefix } from "../lib/cache";
import { auditLog } from "../lib/auditLogger";
import { validateLineMachine } from "./bom";

const router = Router();

router.use(attachActor);

// PRD §2.7 / TRD §8 — drop every BOM cache key after any write.
function invalidateBomCache(): void {
  invalidatePrefix(bomCache, "bom:");
}

// Revision lifecycle guard: item edits are only allowed on an 'active' BOM.
// Sends the error response itself and returns false when the caller should stop.
async function assertBomEditable(bomId: number, res: express.Response): Promise<boolean> {
  const [bom] = await db.select({ status: bomsTable.status }).from(bomsTable).where(eq(bomsTable.id, bomId));
  if (!bom) {
    res.status(404).json({ error: "BOM not found" });
    return false;
  }
  if ((bom.status ?? "active") !== "active") {
    res.status(409).json({ error: "This BOM revision is locked or on hold. Release it before making changes." });
    return false;
  }
  return true;
}

// Resolve the parent BOM id for an item, then apply the editable guard.
async function assertItemEditable(itemId: number, res: express.Response): Promise<boolean> {
  const [item] = await db.select({ bomId: bomItemsTable.bomId }).from(bomItemsTable).where(eq(bomItemsTable.id, itemId));
  if (!item) {
    res.status(404).json({ error: "Item not found" });
    return false;
  }
  return assertBomEditable(item.bomId, res);
}

// ============================================================================
// 1. BOM ENDPOINTS
// ============================================================================

// GET /api/boms/:id - Fetch BOM with revision info
router.get("/boms/:id", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const bomId = Number(id);

    // Fetch BOM with all fields including revision tracking
    const bom = await db
      .select()
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId))
      .limit(1)
      .then((rows) => rows[0]);

    if (!bom) {
      return res.status(404).json({ error: "BOM not found" });
    }

    // Operators cannot open locked/held revisions.
    if ((req.actor?.role ?? "anon") === "operator" && ((bom as any).status ?? "active") !== "active") {
      return res.status(403).json({ error: "This BOM revision is locked or on hold." });
    }

    // Get item count
    const itemCountResult = await db
      .select({ count: count() })
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, bomId), not(eq(bomItemsTable.isDeleted, true))))
      .then((rows) => rows[0]?.count || 0);

    // Get makes count
    const makesResult = await db
      .select({
        makes: sql<string>`COUNT(DISTINCT make_1) FILTER (WHERE make_1 IS NOT NULL)
                           + COUNT(DISTINCT make_2) FILTER (WHERE make_2 IS NOT NULL)
                           + COUNT(DISTINCT make_3) FILTER (WHERE make_3 IS NOT NULL)
                           + COUNT(DISTINCT make_4) FILTER (WHERE make_4 IS NOT NULL)
                           + COUNT(DISTINCT make_5) FILTER (WHERE make_5 IS NOT NULL)
                           + COUNT(DISTINCT make_6) FILTER (WHERE make_6 IS NOT NULL)
                           + COUNT(DISTINCT make_7) FILTER (WHERE make_7 IS NOT NULL)
                           + COUNT(DISTINCT make_8) FILTER (WHERE make_8 IS NOT NULL)`,
      })
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, bomId), not(eq(bomItemsTable.isDeleted, true))))
      .then((rows) => Number(rows[0]?.makes || 0));

    res.json({
      ...bom,
      itemCount: itemCountResult,
      makesCount: makesResult,
    });
  } catch (error) {
    logger.error({ err: error }, "Error fetching BOM");
    res.status(500).json({ error: "Failed to fetch BOM" });
  }
});

// GET /api/boms/:id/revisions - List all revisions in lineage
router.get("/boms/:id/revisions", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const bomId = Number(id);

    // Get the current BOM first
    const currentBom = await db
      .select()
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId))
      .limit(1)
      .then((rows) => rows[0]);

    if (!currentBom) {
      return res.status(404).json({ error: "BOM not found" });
    }

    // Build the chain of revisions (parents and children)
    const chain: any[] = [];
    let current = currentBom;

    // Go up to find root
    while (current.parentBomId) {
      const parent = await db
        .select()
        .from(bomsTable)
        .where(eq(bomsTable.id, current.parentBomId))
        .limit(1)
        .then((rows) => rows[0]);
      if (!parent) break;
      current = parent;
    }

    // Now traverse down collecting all revisions
    const collectRevisions = async (bom: any) => {
      chain.push(bom);
      const children = await db
        .select()
        .from(bomsTable)
        .where(eq(bomsTable.parentBomId, bom.id));
      for (const child of children) {
        await collectRevisions(child);
      }
    };

    await collectRevisions(current);

    res.json(chain);
  } catch (error) {
    logger.error({ err: error }, "Error fetching revisions");
    res.status(500).json({ error: "Failed to fetch revisions" });
  }
});

// POST /api/boms/:id/revisions - Create new revision
router.post("/boms/:id/revisions", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const bomId = Number(id);
    const { revisionLabel, revisionNotes, sourceBomId } = req.body;

    if (!revisionLabel) {
      return res.status(400).json({ error: "Revision label is required" });
    }

    // Validate label uniqueness within lineage
    const currentBom = await db
      .select()
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId))
      .limit(1)
      .then((rows) => rows[0]);

    if (!currentBom) {
      return res.status(404).json({ error: "BOM not found" });
    }

    // Check for duplicate label in full lineage (root + all descendants)
    let root = currentBom;
    while (root.parentBomId) {
      const parent = await db
        .select()
        .from(bomsTable)
        .where(eq(bomsTable.id, root.parentBomId))
        .limit(1)
        .then((rows) => rows[0]);
      if (!parent) break;
      root = parent;
    }

    const lineage: typeof currentBom[] = [];
    const collectLineage = async (bom: typeof currentBom) => {
      lineage.push(bom);
      const children = await db
        .select()
        .from(bomsTable)
        .where(eq(bomsTable.parentBomId, bom.id));

      for (const child of children) {
        await collectLineage(child as typeof currentBom);
      }
    };

    await collectLineage(root);

    // Resolve source BOM for item copy (defaults to current BOM)
    const parsedSourceBomId = Number(sourceBomId);
    const effectiveSourceBomId = Number.isFinite(parsedSourceBomId) && parsedSourceBomId > 0
      ? parsedSourceBomId
      : bomId;

    const sourceBom = lineage.find((bom) => bom.id === effectiveSourceBomId);
    if (!sourceBom) {
      return res.status(400).json({ error: "Selected source revision is not in this BOM lineage" });
    }

    const normalizedLabel = String(revisionLabel).trim().toLowerCase();
    const hasDuplicate = lineage.some(
      (bom) => String(bom.revisionLabel ?? "").trim().toLowerCase() === normalizedLabel,
    );

    if (hasDuplicate) {
      return res.status(400).json({ error: "Revision label already exists in this BOM's lineage" });
    }

    // Create new BOM as child revision
    const newBom = await db
      .insert(bomsTable)
      .values({
        name: currentBom.name,
        description: currentBom.description,
        revisionLabel,
        revisionNotes,
        parentBomId: sourceBom.id,
        isLatest: true,
        createdBy: req.actor?.id || "system",
      })
      .returning();

    // Mark lineage as not latest so only the new revision is latest
    await Promise.all(
      lineage.map((bom) =>
        db
          .update(bomsTable)
          .set({ isLatest: false })
          .where(eq(bomsTable.id, bom.id)),
      ),
    );

    // Copy all active items from selected source BOM to new BOM
    const items = await db
      .select()
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, sourceBom.id), not(eq(bomItemsTable.isDeleted, true))));

    if (items.length > 0) {
      const itemsToInsert = items.map((item) => {
        const { id: _oldId, ...rest } = item;
        return {
        ...rest,
        bomId: newBom[0].id,
        isDeleted: false,
        deletedAt: null,
        deletedBy: null,
        };
      });
      await db.insert(bomItemsTable).values(itemsToInsert as any);
    }

    invalidateBomCache();
    res.json(newBom[0]);
  } catch (error) {
    logger.error({ err: error }, "Error creating revision");
    res.status(500).json({ error: "Failed to create revision" });
  }
});

// ============================================================================
// 1b. BOM DUPLICATION — a completely SEPARATE BOM, not a revision. The /revisions
// route above adds a child into the source's parent_bom_id lineage (isLatest
// flips across the chain); this one inserts a standalone root the operator can
// edit freely without touching the source's revision history at all.
// ============================================================================
router.post("/boms/:id/duplicate", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const bomId = Number(id);
    if (!Number.isInteger(bomId)) {
      return res.status(400).json({ error: "Invalid BOM id" });
    }
    const {
      name: nameInput,
      description: descriptionInput,
      version: versionInput,
      product: productInput,
      customer: customerInput,
      cavityCount: cavityInput,
      lineId: lineInput,
      machineId: machineInput,
    } = req.body ?? {};

    const source = await db
      .select()
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId))
      .limit(1)
      .then((rows) => rows[0]);

    if (!source) {
      return res.status(404).json({ error: "BOM not found" });
    }

    const name = typeof nameInput === "string" && nameInput.trim() ? nameInput.trim() : `${source.name} (Copy)`;
    const description = typeof descriptionInput === "string" && descriptionInput.trim() ? descriptionInput.trim() : source.description;
    // Header overrides: blank/absent fields fall back to the source's values so a
    // straight "duplicate as-is" also works via this same endpoint.
    const version = typeof versionInput === "string" && versionInput.trim() ? versionInput.trim() : source.version;
    const product = typeof productInput === "string" && productInput.trim() ? productInput.trim() : source.product;
    const customer = typeof customerInput === "string" && customerInput.trim() ? customerInput.trim() : source.customer;

    // cavityCount override: integer >= 1 (same rule as POST /bom, Module 5).
    let cavityCount = source.cavityCount;
    if (cavityInput !== undefined && cavityInput !== null && cavityInput !== "") {
      const cavity = Number(cavityInput);
      if (!Number.isInteger(cavity) || cavity < 1) {
        return res.status(400).json({ error: "cavityCount must be an integer >= 1" });
      }
      cavityCount = cavity;
    }

    // Line/machine tagging: only validated/overridden when the caller actually
    // sent one — otherwise the source's tags carry over untouched. validateLineMachine
    // (shared with POST /bom) refuses a machine not on the chosen line's roster.
    let lineId = source.lineId;
    let machineId = source.machineId;
    if (lineInput !== undefined || machineInput !== undefined) {
      const pairing = await validateLineMachine(lineInput, machineInput);
      if ("error" in pairing) {
        return res.status(409).json({ error: pairing.error });
      }
      lineId = pairing.lineId;
      machineId = pairing.machineId;
    }

    const [copy] = await db
      .insert(bomsTable)
      .values({
        name,
        description,
        version,
        product,
        customer,
        cavityCount,
        lineId,
        machineId,
        // Standalone: own lineage root, fresh revision tracking, editable status —
        // a locked/held source still yields an active, workable copy.
        parentBomId: null,
        isLatest: true,
        revisionLabel: null,
        revisionNotes: null,
        revisionNumber: 1,
        status: "active",
      })
      .returning();

    // Copy all active items verbatim (same as the revision route does).
    const items = await db
      .select()
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, bomId), not(eq(bomItemsTable.isDeleted, true))));

    if (items.length > 0) {
      const itemsToInsert = items.map((item) => {
        const { id: _oldId, ...rest } = item;
        return {
          ...rest,
          bomId: copy.id,
          isDeleted: false,
          deletedAt: null,
          deletedBy: null,
        };
      });
      await db.insert(bomItemsTable).values(itemsToInsert as any);
    }

    invalidateBomCache();
    await auditLog({
      event: "BOM_DUPLICATED",
      operatorId: req.actor?.id,
      detail: `BOM #${bomId} "${source.name}" duplicated as standalone BOM #${copy.id} "${copy.name}"`,
      ip: req.ip,
    });
    res.status(201).json(copy);
  } catch (error) {
    logger.error({ err: error }, "Error duplicating BOM");
    res.status(500).json({ error: "Failed to duplicate BOM" });
  }
});

// ============================================================================
// 2. BOM ITEMS ENDPOINTS (12-field support)
// ============================================================================

// GET /api/bom-items?bom_id=:id - Fetch active items
router.get("/bom-items", requireAuth, async (req, res) => {
  try {
    const bomId = Number(req.query.bom_id);
    if (!bomId) {
      return res.status(400).json({ error: "bom_id query parameter required" });
    }

    const items = await db
      .select()
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, bomId), not(eq(bomItemsTable.isDeleted, true))))
      .orderBy(bomItemsTable.srNo);

    res.json(items);
  } catch (error) {
    logger.error({ err: error }, "Error fetching items");
    res.status(500).json({ error: "Failed to fetch items" });
  }
});

// GET /api/bom-items/trash?bom_id=:id - Fetch deleted items
router.get("/bom-items/trash", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.query.bom_id);
    if (!bomId) {
      return res.status(400).json({ error: "bom_id query parameter required" });
    }

    const items = await db
      .select()
      .from(bomItemsTable)
      .where(and(eq(bomItemsTable.bomId, bomId), eq(bomItemsTable.isDeleted, true)))
      .orderBy(bomItemsTable.deletedAt);

    res.json(items);
  } catch (error) {
    logger.error({ err: error }, "Error fetching trash");
    res.status(500).json({ error: "Failed to fetch trash" });
  }
});

// POST /api/bom-items - Create new item (all 12 fields)
router.post("/bom-items", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const {
      bomId,
      srNo,
      feederNumber,
      ucalIntPn,
      quantity,
      reference,
      description,
      package: pkg,
      values,
      make1, mpn1,
      make2, mpn2,
      make3, mpn3,
      make4, mpn4,
      make5, mpn5,
      make6, mpn6,
      make7, mpn7,
      make8, mpn8,
      remarks,
      action,
    } = req.body;

    if (!bomId || !feederNumber || !quantity) {
      return res.status(400).json({ error: "Missing required fields: bomId, feederNumber, quantity" });
    }

    if (!(await assertBomEditable(Number(bomId), res))) return;

    // Auto-generate srNo if not provided
    let finalSrNo = srNo;
    if (!finalSrNo) {
      const lastItem = await db
        .select()
        .from(bomItemsTable)
        .where(eq(bomItemsTable.bomId, bomId))
        .orderBy(sql`CAST(${bomItemsTable.srNo} AS INTEGER) DESC`)
        .limit(1)
        .then((rows) => rows[0]);
      
      const lastNum = lastItem?.srNo ? parseInt(lastItem.srNo) : 0;
      finalSrNo = String(lastNum + 1);
    }

    const newItem = await db
      .insert(bomItemsTable)
      .values({
        bomId,
        srNo: finalSrNo,
        feederNumber,
        // The add-item form still posts the legacy names, so those are what arrive here — but they
        // are STORED in the canonical columns, the ones the report, the PDF and verification read.
        // Writing the legacy columns instead kept a manually added item invisible everywhere that
        // mattered. See the PATCH handler for the edit-side half of this split.
        internalPartNumber: ucalIntPn,
        quantity,
        referenceLocation: reference,
        description,
        packageDescription: pkg,
        values: values || null,
        make1: make1,
        mpn1: mpn1,
        make2: make2,
        mpn2: mpn2,
        make3: make3,
        mpn3: mpn3,
        make4: make4,
        mpn4: mpn4,
        make5: make5,
        mpn5: mpn5,
        make6: make6,
        mpn6: mpn6,
        make7: make7,
        mpn7: mpn7,
        make8: make8,
        mpn8: mpn8,
        remarks,
        action,
        // Defaults
        partNumber: feederNumber, // Legacy field
        itemName: description || feederNumber, // Legacy field (item_name is NOT NULL in DB)
      })
      .returning();

    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM #${bomId}: item "${feederNumber}" added`, ip: req.ip });
    res.status(201).json(newItem[0]);
  } catch (error) {
    logger.error({ err: error }, "Error creating item");
    res.status(500).json({ error: "Failed to create item" });
  }
});

// PATCH /api/bom-items/:id - Update existing item (inline edit)
router.patch("/bom-items/:id", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const itemId = Number(id);

    if (!(await assertItemEditable(itemId, res))) return;

    const {
      srNo,
      feederNumber,
      // The edit dialog sends the whole row back, so these arrive under their canonical names.
      // bom_items carries a second, vestigial set (ucal_int_pn / reference / package) that nothing
      // reads — writing those made edits invisible to the report, the PDF and verification, which
      // all read the columns below.
      internalPartNumber,
      quantity,
      referenceLocation,
      description,
      packageDescription,
      values,
      make1, mpn1,
      make2, mpn2,
      make3, mpn3,
      make4, mpn4,
      make5, mpn5,
      make6, mpn6,
      make7, mpn7,
      make8, mpn8,
      remarks,
      action,
    } = req.body;

    const updateData: any = {};
    if (srNo !== undefined) updateData.srNo = srNo;
    if (feederNumber !== undefined) updateData.feederNumber = feederNumber;
    if (internalPartNumber !== undefined) updateData.internalPartNumber = internalPartNumber;
    if (quantity !== undefined) updateData.quantity = quantity;
    if (referenceLocation !== undefined) updateData.referenceLocation = referenceLocation;
    if (description !== undefined) updateData.description = description;
    if (packageDescription !== undefined) updateData.packageDescription = packageDescription;
    if (values !== undefined) updateData.values = values;
    if (make1 !== undefined) updateData.make1 = make1;
    if (mpn1 !== undefined) updateData.mpn1 = mpn1;
    if (make2 !== undefined) updateData.make2 = make2;
    if (mpn2 !== undefined) updateData.mpn2 = mpn2;
    if (make3 !== undefined) updateData.make3 = make3;
    if (mpn3 !== undefined) updateData.mpn3 = mpn3;
    if (make4 !== undefined) updateData.make4 = make4;
    if (mpn4 !== undefined) updateData.mpn4 = mpn4;
    if (make5 !== undefined) updateData.make5 = make5;
    if (mpn5 !== undefined) updateData.mpn5 = mpn5;
    if (make6 !== undefined) updateData.make6 = make6;
    if (mpn6 !== undefined) updateData.mpn6 = mpn6;
    if (make7 !== undefined) updateData.make7 = make7;
    if (mpn7 !== undefined) updateData.mpn7 = mpn7;
    if (make8 !== undefined) updateData.make8 = make8;
    if (mpn8 !== undefined) updateData.mpn8 = mpn8;
    if (remarks !== undefined) updateData.remarks = remarks;
    if (action !== undefined) updateData.action = action;

    const updated = await db
      .update(bomItemsTable)
      .set(updateData)
      .where(eq(bomItemsTable.id, itemId))
      .returning();

    if (updated.length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM item #${itemId} edited`, ip: req.ip });
    res.json(updated[0]);
  } catch (error) {
    logger.error({ err: error }, "Error updating item");
    res.status(500).json({ error: "Failed to update item" });
  }
});

// DELETE /api/bom-items/:id - Soft delete (move to trash)
router.delete("/bom-items/:id", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const itemId = Number(id);

    if (!(await assertItemEditable(itemId, res))) return;

    const updated = await db
      .update(bomItemsTable)
      .set({
        isDeleted: true,
        deletedAt: new Date(),
        deletedBy: req.actor?.id || "system",
      })
      .where(eq(bomItemsTable.id, itemId))
      .returning();

    if (updated.length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM item #${itemId} moved to trash`, ip: req.ip });
    res.json({ success: true, deleted: updated[0] });
  } catch (error) {
    logger.error({ err: error }, "Error deleting item");
    res.status(500).json({ error: "Failed to delete item" });
  }
});

// PATCH /api/bom-items/:id/restore - Restore from trash
router.patch("/bom-items/:id/restore", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const itemId = Number(id);

    if (!(await assertItemEditable(itemId, res))) return;

    const updated = await db
      .update(bomItemsTable)
      .set({
        isDeleted: false,
        deletedAt: null,
        deletedBy: null,
      })
      .where(eq(bomItemsTable.id, itemId))
      .returning();

    if (updated.length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    invalidateBomCache();
    await auditLog({ event: "BOM_RESTORED", operatorId: req.actor?.id, detail: `BOM item #${itemId} restored from trash`, ip: req.ip });
    res.json(updated[0]);
  } catch (error) {
    logger.error({ err: error }, "Error restoring item");
    res.status(500).json({ error: "Failed to restore item" });
  }
});

// DELETE /api/bom-items/:id/permanent - Hard delete (irreversible)
router.delete("/bom-items/:id/permanent", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { id } = req.params;
    const itemId = Number(id);

    const deleted = await db
      .delete(bomItemsTable)
      .where(eq(bomItemsTable.id, itemId))
      .returning();

    if ((deleted as any[]).length === 0) {
      return res.status(404).json({ error: "Item not found" });
    }

    invalidateBomCache();
    await auditLog({ event: "BOM_PERMANENTLY_DELETED", operatorId: req.actor?.id, detail: `BOM item #${itemId} permanently deleted`, ip: req.ip });
    res.json({ success: true, message: "Item permanently deleted" });
  } catch (error) {
    logger.error({ err: error }, "Error permanently deleting item");
    res.status(500).json({ error: "Failed to permanently delete item" });
  }
});

export default router;
