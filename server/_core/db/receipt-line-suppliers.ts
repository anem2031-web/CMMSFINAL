import { eq, inArray } from "drizzle-orm";
import { catalogSuppliers, inventoryLots, warehouseReceiptItems, warehouseReceipts } from "../../../drizzle/schema";
import { approvedLines } from "./receipt-supplier-scope";
import { getDb } from "./client";

// Explicit scope for the reviewed manual-invoice correction. Never infer by tax ID.
const receipts = new Map<number, string>([
  [510120, "RCV-2026-510120"],
  [570001, "RCV-2026-540163"],
  [600006, "RCV-2026-600006"],
  [630007, "RCV-2026-630007"],
  [660019, "RCV-2026-660012"],
  [660053, "RCV-2026-660053"],
  [660085, "RCV-2026-660085"],
  [660139, "RCV-2026-660137"],
  [720004, "RCV-2026-690002"],
]);
type Header = { id: number; receiptNumber: string; vendorName?: string | null };
type Line = { receiptId: number; id: number; purchaseOrderItemId: number | null; inventoryId: number | null; supplierId: number | null; name: string | null };
export async function supplierLines(ids: number[], tx?: NonNullable<Awaited<ReturnType<typeof getDb>>>) {
  const scope = Array.from(new Set(ids.filter(id => receipts.has(id))));
  if (!scope.length) return [];
  const db = tx ?? await getDb();
  if (!db) throw new Error("Database unavailable");
  const rows = await db.select({
    receiptId: warehouseReceiptItems.receiptId, id: warehouseReceiptItems.id,
    purchaseOrderItemId: warehouseReceiptItems.purchaseOrderItemId, inventoryId: warehouseReceiptItems.inventoryId,
    supplierId: inventoryLots.catalogSupplierId, name: catalogSuppliers.nameAr,
    receiptNumber: warehouseReceipts.receiptNumber, lotId: inventoryLots.id,
  }).from(warehouseReceiptItems)
    .innerJoin(warehouseReceipts, eq(warehouseReceipts.id, warehouseReceiptItems.receiptId))
    .leftJoin(inventoryLots, eq(inventoryLots.receiptItemId, warehouseReceiptItems.id))
    .leftJoin(catalogSuppliers, eq(catalogSuppliers.id, inventoryLots.catalogSupplierId))
    .where(inArray(warehouseReceiptItems.receiptId, scope));
  return rows.filter(r => receipts.get(r.receiptId) === r.receiptNumber).map(r => ({
    ...r, name: approvedLines.some(([receipt, line, lot, po, supplier]) =>
      r.receiptId === receipt && r.id === line && r.lotId === lot &&
      r.purchaseOrderItemId === po && r.supplierId === supplier) ? r.name : null,
  }));
}

export function supplierSummary(lines: Line[]) {
  const named = lines.filter(l => l.name);
  if (!named.length) return null;
  if (new Set(named.map(l => l.supplierId)).size > 1) return "عدة موردين";
  return named.length === lines.length ? named[0].name : "تحديد المورد غير مكتمل";
}

export async function receiptHeaders<T extends Header>(rows: T[]) {
  const lines = await supplierLines(rows.map(r => r.id));
  if (!lines.length) return rows;
  return rows.map(r => {
    if (receipts.get(r.id) !== r.receiptNumber) return r;
    const label = supplierSummary(lines.filter(l => l.receiptId === r.id));
    return label ? { ...r, vendorName: label } : r;
  });
}

export async function receiptDetail<T extends Header, I extends {id: number}>(r: T, items: I[]) {
  const lines = receipts.get(r.id) === r.receiptNumber ? await supplierLines([r.id]) : [];
  const label = supplierSummary(lines);
  if (!label) return { ...r, items };
  return { ...r, vendorName: label, items: items.map(item => {
    const match = lines.find(l => l.id === item.id && l.name);
    return match ? { ...item, supplierName: match.name, catalogSupplierId: match.supplierId } : item;
  }) };
}
