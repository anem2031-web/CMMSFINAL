import { reserveOnce } from "./document-save.ts";
import { sql, type SQL } from "drizzle-orm";
import { riyadhTime, utcTime } from "./timestamp-audit/clock.ts";

// Historical widths apply only when checking already issued numbers.
// Source names are constants, never supplied by an RPC.
const series = {
  DFT: ["purchase_orders", "poNumber", 4],
  PB: ["purchase_packages", "packageNumber", 5, "purchase_package_number_counter"],
  DPB: ["delegate_pricing_bundles", "bundleNumber", 6],
  PM: ["pmv2_tasks", "displayNumber", 3],
  MT: ["tickets", "ticketNumber", 5, "ticket_number_counter"],
  "EXT-OUT": ["external_maintenance_jobs", "exitDocumentNumber", 5],
  "EXT-RET": ["external_maintenance_jobs", "returnDocumentNumber", 5],
  "EXT-HND": ["external_maintenance_jobs", "handoverDocumentNumber", 5],
  RCV: ["warehouse_receipts", "receiptNumber", 4],
  RTN: ["warehouse_returns", "returnNumber", 4],
  DLV: ["delivery_documents", "deliveryNumber", 4, "delivery_number_counter"],
  WIS: ["warehouse_issue_batches", "issueNumber", 6, "warehouse_issue_batch_number_counter"],
  OPR: ["operational_issue_orders", "orderNumber", 6],
  TRF: ["warehouse_transfers", "transferNumber", 6, "warehouse_transfer_number_counter"],
  TRB: ["warehouse_transfer_batches", "batchNumber", 6, "warehouse_transfer_batch_number_counter"],
  CNT: ["inventory_count_operations", "operationNumber", 4, "inventory_count_number_counter"],
  ADJ: ["inventory_settlements", "settlementNumber", 4, "inventory_settlement_number_counter"],
  DO: ["disposal_operations", "operationNumber", 6, "disposal_number_counter"],
  IMP: ["improvement_ideas", "requestNumber", 5],
  PRJ: ["construction_projects", "projectNumber", 4],
} as const;

export type DocumentSeries = keyof typeof series;
type Writer = { execute(query: SQL): Promise<unknown> };
const maxSequence = 4294967295;

export function documentYear(at = new Date()) {
  return Number(riyadhTime(utcTime(at.getTime())).slice(0, 4));
}

// PR and LOT retain their existing independent annual reservation tables.
export function formatDocumentNumber(prefix: DocumentSeries | "PR" | "LOT", year: number, seq: number) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999 ||
      !Number.isSafeInteger(seq) || seq < 1 || seq > maxSequence)
    throw new Error("تعذّر تحديد رقم مستند صالح.");
  return prefix + "-" + annualSuffix(year, seq);
}

// Custody has a permanent delegate code and a separate annual sequence per delegate.
export function annualSuffix(year: number, seq: number) {
  return String(year).slice(-2) + "-" + String(seq).padStart(3, "0");
}

async function queryRows(tx: Writer, query: SQL): Promise<Record<string, unknown>[]> {
  const result = await tx.execute(query);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("تعذّر التحقق من أرقام المستندات.");
  return result[0];
}

// Check exact keys, not a textual MAX. In particular MT children do not
// consume parent numbers. Skip deleted legacy reservations as well.
async function occupied(tx: Writer, prefix: DocumentSeries, year: number, start: number, size: number) {
  const [table, field, width, counter] = series[prefix];
  const codes = new Map<string, number>();
  const end = Math.min(start + size - 1, maxSequence);
  for (let seq = start; seq <= end; seq++) {
    codes.set(formatDocumentNumber(prefix, year, seq), seq);
    // Historical imports can have different zero padding.
    for (const digits of [width, 3, 4, 5, 6])
      codes.set(prefix + "-" + year + "-" + String(seq).padStart(digits, "0"), seq);
  }
  const column = sql.identifier(field);
  const reservations = counter
    ? sql`UNION ALL SELECT NULL AS code, id AS legacyId FROM ${sql.identifier(counter)}
        WHERE year=${year} AND id BETWEEN ${start} AND ${end}`
    : sql``;
  const rows = await queryRows(tx, sql`SELECT ${column} AS code, NULL AS legacyId
    FROM ${sql.identifier(table)} WHERE ${column} IN (${sql.join(Array.from(codes.keys()).map(code => sql`${code}`), sql`, `)})
    ${reservations}`);
  const taken = new Set<number>();
  for (const row of rows) {
    const seq = row.legacyId == null ? codes.get(String(row.code).trim().toUpperCase()) : Number(row.legacyId);
    if (seq == null || !Number.isInteger(seq) || seq < start || seq > end)
      throw new Error("تعذرت مطابقة رقم مستند سابق.");
    taken.add(seq);
  }
  return taken;
}

// The caller must supply a transaction, including on the first issue of a
// year. Each lock covers only one series/year. No fallback to a guessed 001.
export async function allocateDocumentNumber(tx: Writer, prefix: DocumentSeries | "PR" | "LOT", at = new Date()) {
  return reserveOnce(tx, () => allocateInTransaction(tx, prefix, documentYear(at)));
}

async function allocateInTransaction(tx: Writer, prefix: DocumentSeries | "PR" | "LOT", year: number) {
  if (prefix === "PR") return allocatePurchaseNumber(tx, year);
  if (prefix === "LOT") return allocateLotNumber(tx, year);
  await tx.execute(sql`INSERT INTO document_year_sequences (series, sequenceYear, lastNumber)
    VALUES (${prefix}, ${year}, 0) ON DUPLICATE KEY UPDATE lastNumber=lastNumber`);
  const key = sql`series=${prefix} AND sequenceYear=${year}`;
  const rows = await queryRows(tx, sql`SELECT lastNumber FROM document_year_sequences WHERE ${key} FOR UPDATE`);
  const previous = rows[0]?.lastNumber;
  if (rows.length !== 1 || typeof previous !== "number" || !Number.isSafeInteger(previous) || previous < 0)
    throw new Error("عدّاد المستندات السنوي غير صالح.");
  let next = previous + 1;
  // The usual path checks just one candidate. At cutover, skip runs of
  // occupied old numbers in bounded batches without jumping over unused gaps.
  let size = 1;
  while (next <= maxSequence) {
    const used = await occupied(tx, prefix, year, next, size);
    const stop = next + size;
    while (used.has(next)) next++;
    if (next < stop) break;
    size = 96; // At most 480 candidate codes per lookup.
  }
  const code = formatDocumentNumber(prefix, year, next);
  const result = await tx.execute(sql`UPDATE document_year_sequences SET lastNumber=${next}
    WHERE ${key} AND lastNumber=${previous}`) as [{ affectedRows: number; warningStatus?: number }];
  if (result[0]?.affectedRows !== 1 || result[0].warningStatus) throw new Error("تعذّر حجز رقم المستند.");
  return code;
}

// For writers that historically reserve before creating the document.
// A subsequent failure may leave a gap, never a reusable number.
export async function reserveDocumentNumber(db: { transaction<T>(fn: (tx: Writer) => Promise<T>): Promise<T> } | null, prefix: DocumentSeries) {
  if (!db) throw new Error("قاعدة البيانات غير متاحة");
  return db.transaction(tx => allocateDocumentNumber(tx, prefix));
}

// Must use the order writer's transaction. The upsert locks one year's row
// until both the request and its items commit, including the first reservation.
async function allocatePurchaseNumber(tx: Writer, year: number) {
  for (;;) {
    const [write] = await tx.execute(sql`INSERT INTO purchase_order_year_sequences (sequenceYear,lastNumber)
      VALUES (${year},1) ON DUPLICATE KEY UPDATE lastNumber=lastNumber+1`) as
      [{ affectedRows: number; warningStatus?: number }];
    if (![1, 2].includes(write?.affectedRows) || write.warningStatus) {
      throw new Error("تعذّر تحديث عدّاد طلبات الشراء السنوي.");
    }
    const [rows] = await tx.execute(sql`SELECT lastNumber FROM purchase_order_year_sequences
      WHERE sequenceYear=${year} FOR UPDATE`) as [{ lastNumber: number }[]];
    const seq = rows[0]?.lastNumber;
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > 4294967295) {
      throw new Error("رقم طلب الشراء السنوي غير صالح.");
    }
    const poNumber = formatDocumentNumber("PR", year, seq);
    const legacy = [3, 4, 5, 6].map(width => "PR-" + year + "-" + String(seq).padStart(width, "0"));
    // A legacy reservation can outlive its deleted order. Check both indexed
    // keys without using the former global counter as this year's starting point.
    const [used] = await tx.execute(sql`SELECT 1 FROM purchase_order_number_counter WHERE id=${seq} AND year=${year}
      UNION ALL SELECT 1 FROM purchase_orders WHERE poNumber IN (${poNumber}, ${sql.join(legacy.map(code => sql`${code}`), sql`, `)}) LIMIT 1`) as [unknown[]];
    if (!Array.isArray(used)) throw new Error("تعذّر التحقق من رقم طلب الشراء.");
    if (used.length === 0) return poNumber;
  }
}

async function allocateLotNumber(tx: Writer, year: number) {
  // Preserve the LOT annual cursor and the separate QR-token lifecycle.
  // The per-year counter row is incremented inside the caller's DB transaction,
  // so concurrent LOT creation cannot receive the same sequence number.
  await tx.execute(sql`
    INSERT INTO inventory_lot_number_counter (year, lastNumber)
    VALUES (${year}, 1)
    ON DUPLICATE KEY UPDATE lastNumber = lastNumber + 1
  `);

  const rows = await queryRows(tx, sql`
    SELECT lastNumber
    FROM inventory_lot_number_counter
    WHERE year = ${year} FOR UPDATE
  `);
  const sequence = Number(rows[0]?.lastNumber ?? 0);
  if (rows.length !== 1 || !Number.isInteger(sequence) || sequence < 1) {
    throw new Error("تعذر توليد الرقم التسلسلي لدفعة المخزون");
  }
  return formatDocumentNumber("LOT", year, sequence);
}
