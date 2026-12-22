import { describe, expect, it, vi } from "vitest";
import { receiptPrintQuantities } from "../_core/db/receipt-print-quantities";
import { buildReceiptHtml } from "../../client/src/lib/printReceiptDocument";

vi.mock("../../client/src/contexts/LanguageContext", () => ({ useLanguage: vi.fn() }));

const line = { id: 1, inventoryId: 9, purchaseOrderItemId: 22 };
const movement = {
  inventoryId: 9, purchaseOrderItemId: 22, receiptItemId: 1, lotId: 30,
  unitSnapshot: null, issueUnit: "قطعة", conversionFactor: "116893.0000",
  originalQuantity: "233786.000", quantity: 233786,
};

describe("receipt print quantities", () => {
  it("prints the actual inbound quantity, even for a fully issued lot", async () => {
    const stockEntry = receiptPrintQuantities([line], [movement])(line, "قطعة");
    const html = await buildReceiptHtml({ receiptNumber: "RCV-2026-840015", receivedAt: "2026-12-19",
      items: [{ receivedQuantity: "2.000", unit: "قطعة", stockEntry, unitCost: 20, lineTotal: 46 }] }, "ar");
    const headers = ["الكمية قبل التحويل", "سعر وحدة الشراء", "معامل التحويل", "الكمية بعد التحويل"];
    let position = -1;
    for (const title of headers) {
      expect(html.indexOf(title)).toBeGreaterThan(position);
      position = html.indexOf(title);
    }
    for (const n of [2, 116893, 233786])
      expect(html).toContain("<bdi>" + n.toLocaleString("ar-SA") + "</bdi>");
  });

  it("separates repeated inventory lines and keeps factor 1 visible", () => {
    const second = { ...line, id: 2 };
    const lookup = receiptPrintQuantities([line, second], [
      { ...movement, receiptItemId: 2, lotId: 31, conversionFactor: "1.0000", quantity: 5, originalQuantity: "5" },
      movement,
    ]);
    expect(lookup(line, null)?.quantity).toBe(233786);
    expect(lookup(second, null)).toEqual({ quantity: 5, unit: "قطعة", factor: "1.0000" });
  });

  it("keeps the historical unit after a later unit approval", () => {
    const lookup = receiptPrintQuantities([line], [
      { ...movement, quantity: 2, unitSnapshot: "كرتون", originalQuantity: "50", conversionFactor: "25" },
    ]);
    expect(lookup(line, "قطعة")).toEqual({ quantity: 2, unit: "كرتون", factor: null });
  });

  it("does not invent a conversion for missing or ambiguous legacy movements", () => {
    const legacy = { ...movement, lotId: null, receiptItemId: null, issueUnit: null, originalQuantity: null, conversionFactor: null };
    expect(receiptPrintQuantities([line], [legacy])(line, "كيس")).toEqual({ quantity: 233786, unit: "كيس", factor: null });
    expect(receiptPrintQuantities([line, { ...line, id: 2 }], [legacy])(line, null)).toBeNull();
    expect(receiptPrintQuantities([line], [movement, movement])(line, null)).toBeNull();
    expect(receiptPrintQuantities([line], [])(line, null)).toBeNull();
    expect(receiptPrintQuantities([line], [{ ...movement, receiptItemId: 7 }])(line, null)).toBeNull();
  });

  it("preserves fractional factors and escapes both units in the printed table", async () => {
    const receipt = { receiptNumber: "RCV-1", receivedAt: "2026-12-19",
      items: [{ purchaseUnit: "<box>", receivedQuantity: 10,
        stockEntry: { quantity: 12.345, unit: "<piece>", factor: "1.2345" } }, { receivedQuantity: 3 }] };
    const html = await buildReceiptHtml(receipt, "en");
    for (const value of ["Quantity before conversion", "Conversion factor", "Quantity after conversion",
      "1.2345", "12.345", "&lt;box&gt;", "&lt;piece&gt;", 'class="qty stock-qty">—'])
      expect(html).toContain(value);
    expect(await buildReceiptHtml(receipt, "ur")).toContain("تبدیلی کے بعد مقدار");
  });
});
