import { transientNumberConflict, waitForNumberRetry } from "../document-save.ts";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { normalizeSupplierVat } from "../../../shared/purchase-receipt-totals.ts";
import { utcTime } from "../timestamp-audit/clock.ts";
import { allocateNumber, rows, writeOne, type CustodyTx } from "./numbering.ts";
import { loadForIssue, type Invoice } from "./history.ts";
import { custodyInput, verifyPhotos, type CustodyInput, type ReadUpload } from "./photos.ts";

type Actor = { id: number; role: string };
type User = Actor & { name: string; isActive: number };
type Output = { id: number; statementCode: string };
type Photos = Awaited<ReturnType<typeof verifyPhotos>>;
type Selection = Awaited<ReturnType<typeof loadForIssue>>;

// Server-side dependencies only. Recheck actor and every receipt on each call.
export interface CustodyIssuePort {
  transaction<T>(work: (tx: CustodyTx) => Promise<T>): Promise<T>;
  canIssue(tx: CustodyTx, actor: User, delegateId: number, receiptIds: number[]): Promise<boolean>;
  readUpload: ReadUpload;
  checkPreview?: (data:Selection)=>void;
  now?: () => number;
}

async function check(tx: CustodyTx, actor: Actor, input: CustodyInput, hash: string, port: CustodyIssuePort) {
  const users = await rows<User>(tx, sql`SELECT id,name,role,isActive FROM users
    WHERE id IN (${actor.id},${input.delegateId}) ORDER BY id FOR UPDATE`);
  const by = users.find(u => u.id === actor.id);
  const delegate = users.find(u => u.id === input.delegateId);
  if (!by || by.isActive !== 1 || by.role !== actor.role || !by.name?.trim() ||
      !delegate?.name?.trim() || delegate.isActive !== 1 ||
      await port.canIssue(tx, { ...by }, delegate.id, [...input.receiptIds, ...input.lateReceiptIds]) !== true)
    throw new Error("غير مصرح بإصدار الكشف لهذه السندات.");
  const [previous] = await rows<Output & { preparedById: number; requestHash: string }>(tx, sql`
    SELECT id,statementCode,preparedById,requestHash FROM custody_statements
    WHERE idempotencyKey=${input.idempotencyKey} FOR UPDATE`);
  if (previous && (previous.preparedById !== by.id || previous.requestHash !== hash))
    throw new Error("استُخدم مفتاح الإصدار لطلب مختلف.");
  return { by, delegate, replay: previous && { id: previous.id, statementCode: previous.statementCode } };
}

async function insert(tx: CustodyTx, query: SQL) {
  const id = await writeOne(tx, query);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("تعذر تحديد معرّف السجل المحفوظ.");
  return id;
}

function money(cents: bigint) {
  const amount = cents < BigInt(0) ? -cents : cents;
  if (amount > BigInt("999999999999999999")) throw new Error("إجمالي الكشف خارج النطاق.");
  return (cents < BigInt(0) ? "-" : "") + String(amount / BigInt(100)) + "." + String(amount % BigInt(100)).padStart(2, "0");
}

function totals({fresh, credits}: Selection) {
  const sum = (field: "subtotal" | "taxAmount" | "grandTotal") =>
    fresh.reduce((value, invoice) => {
      const [whole, fraction = ""] = String(invoice.header[field]).split(".");
      return value + BigInt(whole + fraction.padEnd(2,"0"));
    }, BigInt(0));
  const net = sum("subtotal"), tax = sum("taxAmount"), gross = sum("grandTotal");
  if (net + tax !== gross || credits.some(c => c.amountHalalas >= 0))
    throw new Error("تعذرت مطابقة إجماليات كشف التصفية.");
  const deductions = credits.reduce((v, c) => v + BigInt(c.amountHalalas), BigInt(0));
  return { net: money(net), tax: money(tax), gross: money(gross),
    deductions: money(deductions), total: money(gross + deductions) };
}

async function saveInvoice(tx: CustodyTx, invoice: Invoice, statementId: number, sequence: number,
    now: string, items: Map<number, number>) {
  const h = invoice.header;
  const summary = Array.from(new Set(invoice.details.map(d => d.itemName))).join("، ");
  const invoiceId = await insert(tx, sql`INSERT INTO custody_statement_invoices
    (statementId,sequenceNumber,receiptId,receiptNumber,invoiceNumber,invoiceDate,vendorName,vendorTaxNumber,unregisteredSupplierId,
     description,itemCount,subtotal,taxAmount,grandTotal,createdAt)
    VALUES (${statementId},${sequence},${h.id},${h.receiptNumber},${h.invoiceNumber!.trim()},${h.invoiceDate},
      ${h.vendorName},${h.unregisteredSupplierId ? null : normalizeSupplierVat(h.vendorTaxNumber!)},${h.unregisteredSupplierId},${summary},${invoice.details.length},
      ${h.subtotal},${h.taxAmount},${h.grandTotal},${now})`);
  let position = 0;
  for (const l of invoice.details) {
    const itemId = await insert(tx, sql`INSERT INTO custody_statement_items
      (statementInvoiceId,sequenceNumber,receiptItemId,purchaseOrderId,purchaseOrderItemId,bundleId,purchasedById,
       itemName,receivedQuantity,purchaseUnit,unitCost,taxRate,taxAmount,lineTotal,sectionId,sectionName,
       requestedById,requesterName,recipientsSnapshot,lotsSnapshot,createdAt)
      VALUES (${invoiceId},${++position},${l.id},${l.purchaseOrderId},${l.purchaseOrderItemId},${l.bundleId},${l.purchasedById},
        ${l.itemName},${l.receivedQuantity},${l.purchaseUnit},${l.unitCost},${l.taxRate},${l.taxAmount},${l.lineTotal},
        ${l.sectionId},${l.sectionName},${l.requestedById},${l.requester},${JSON.stringify(l.recipients)},${JSON.stringify(l.lots)},${now})`);
    items.set(l.id, itemId);
  }
  return invoiceId;
}

async function saveDetails(tx: CustodyTx, statementId: number, by: User, data: Selection, photos: Photos, now: string) {
  const invoices = new Map<number, number>(), returns = new Map<number, number>(), items = new Map<number, number>();
  for (const invoice of data.fresh) {
    invoices.set(invoice.header.id, await saveInvoice(tx, invoice, statementId, invoices.size + 1, now, items));
  }
  for (const c of data.credits) {
    const original = items.get(c.receiptItemId) ?? data.originalItems.get(c.receiptItemId)?.id;
    if (!original || !c.completedAt) throw new Error("تعذّر ربط المرتجع بالبند الأصلي.");
    const deduction = BigInt(c.amountHalalas);
    const id = await insert(tx, sql`INSERT INTO custody_statement_returns
      (statementId,originalStatementItemId,returnId,returnNumber,refundSettlementId,refundReference,
       returnedQuantity,returnedUnit,originalRefundAmount,deductionAmount,currency,refundCompletedAt,createdAt)
      VALUES (${statementId},${original},${c.returnId},${c.returnNumber},${c.refundId},${c.reference},
        ${c.returnedQuantity},${c.returnedUnit},${money(-deduction)},${money(deduction)},'SAR',${c.completedAt},${now})`);
    returns.set(c.returnId, id);
  }
  for (const photo of photos) {
    const invoice = photo.kind === "invoice" ? invoices.get(photo.sourceId) : null;
    const refund = photo.kind === "return_notice" ? returns.get(photo.sourceId) : null;
    if (!invoice && !refund) throw new Error("صورة دون مستند مطابق.");
    await insert(tx, sql`INSERT INTO custody_statement_attachments
      (statementInvoiceId,statementReturnId,attachmentType,fileName,fileKey,mimeType,fileSize,
       uploadedById,uploadedByName,uploadedAt,createdAt)
      VALUES (${invoice},${refund},${photo.kind},${photo.fileName},${photo.fileKey},${photo.mimeType},
        ${photo.fileSize},${by.id},${by.name},${photo.uploadedAt},${now})`);
  }
}

function retryable(error: unknown) {
  const e = error as { code?: string; errno?: number; message?: string; cause?: unknown };
  const cause = (e?.cause ?? e) as typeof e;
  return transientNumberConflict(error) ||
    (cause?.errno === 1062 && /uq_custody_(delegate_code|idempotency)/i.test(cause.message ?? ""));
}

export async function issueCustodyStatement(port: CustodyIssuePort, actor: Actor, raw: unknown): Promise<Output> {
  const input = custodyInput.parse(raw);
  const hash = createHash("sha256").update(JSON.stringify([actor.id, input])).digest("hex");
  const prior = await port.transaction(async tx => (await check(tx, actor, input, hash, port)).replay);
  if (prior) return prior;
  const photos = await verifyPhotos(actor.id, input, (id, target) => port.readUpload(id, target));
  for (let attempt = 1; ; attempt++) {
    try {
      return await port.transaction(async tx => {
        const { by, delegate, replay } = await check(tx, actor, input, hash, port);
        if (replay) return replay;
        const data = await loadForIssue(tx, delegate, input.receiptIds, input.lateReceiptIds);
        port.checkPreview?.(data);
        const notices = new Set(photos.filter(p => p.kind === "return_notice").map(p => p.sourceId));
        if (notices.size !== data.credits.length || data.credits.some(c => !notices.has(c.returnId)))
          throw new Error("أرفق صورة لكل إشعار مرتجع مطابق ثم أعد المحاولة.");
        const values = totals(data);
        const now = utcTime(port.now?.() ?? Date.now());
        const { code, number, date } = await allocateNumber(tx, delegate.id, now);
        const id = await insert(tx, sql`INSERT INTO custody_statements
          (statementNumber,statementCode,requestHash,statementDate,delegateId,delegateName,preparedById,preparedByName,
           invoiceCount,returnCount,subtotal,taxAmount,grandTotal,returnsTotal,netTotal,notes,idempotencyKey,createdAt,issuedAt)
          VALUES (${number},${code},${hash},${date},${delegate.id},${delegate.name},${by.id},${by.name},
            ${data.fresh.length},${data.credits.length},${values.net},${values.tax},${values.gross},
            ${values.deductions},${values.total},${input.notes || null},${input.idempotencyKey},${now},${now})`);
        await saveDetails(tx, id, by, data, photos, now);
        return { id, statementCode: code };
      });
    } catch (error) {
      if (attempt >= 3 || !retryable(error)) throw error;
      await waitForNumberRetry(attempt);
    }
  }
}
