import { groupReadRows } from "../authz/read-batch";

type Line = { id: number; inventoryId: number | null; purchaseOrderItemId: number | null };
type Inbound = {
  inventoryId: number;
  purchaseOrderItemId: number | null;
  lotId: number | null;
  receiptItemId: number | null;
  quantity: number;
  unitSnapshot: string | null;
  issueUnit: string | null;
  conversionFactor: string | null;
  originalQuantity: string | null;
};

// Both collections are scoped to one receipt. A legacy movement without a lot
// is usable only when it matches exactly one line and vice versa.
export function receiptPrintQuantities(lines: Line[], movements: Inbound[]) {
  const byInventory = groupReadRows(movements, m => m.inventoryId);
  const legacyKeys = new Map<string, number>();
  const key = (line: Pick<Line, "inventoryId" | "purchaseOrderItemId">) =>
    line.inventoryId + "/" + line.purchaseOrderItemId;
  for (const line of lines) legacyKeys.set(key(line), (legacyKeys.get(key(line)) ?? 0) + 1);

  return (line: Line, currentUnit: string | null) => {
    const matches = (byInventory.get(line.inventoryId ?? -1) ?? []).filter(m =>
      m.lotId != null ? m.receiptItemId === line.id :
        key(m) === key(line) && legacyKeys.get(key(line)) === 1
    );
    if (matches.length !== 1) return null;
    const movement = matches[0];
    // Unit approval can subsequently rescale the lot, but not the purchase
    // transaction. Never print the new factor beside a historical quantity.
    const sameBasis = movement.originalQuantity != null &&
      Number(movement.originalQuantity) === movement.quantity &&
      (!movement.unitSnapshot || movement.unitSnapshot === movement.issueUnit);
    return {
      quantity: movement.quantity,
      unit: movement.unitSnapshot || movement.issueUnit || currentUnit,
      factor: sameBasis ? movement.conversionFactor : null,
    };
  };
}
