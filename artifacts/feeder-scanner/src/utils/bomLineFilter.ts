// Step 3 of New Changeover offers only the BOMs belonging to the line picked in step 1.
//
// Untagged BOMs (lineId null — every BOM that predates line assignment) stay in the list, so
// a line whose BOMs have not been assigned yet is still runnable. Without that the filter
// would hide every BOM on an un-migrated install and no changeover could start.
//
// The MACHINE is deliberately not part of the match: a BOM assigned to the same line but
// another machine is still offered, and picking one does not force the machine to agree. That
// is the agreed behaviour — POST /api/sessions no longer refuses the mismatch either.
type BomLineTag = { lineId?: number | null };

export function bomMatchesLine(bom: BomLineTag, lineId: number | null): boolean {
  const bomLine = bom.lineId ?? null;
  return bomLine === null || bomLine === lineId;
}
