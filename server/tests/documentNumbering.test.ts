import { usageDocumentReference } from "../../client/src/lib/system-usage-tracker";
import { createRequire } from "node:module";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  allocateDocumentNumber, documentYear, formatDocumentNumber, reserveDocumentNumber,
  type DocumentSeries,
} from "../services/document-numbering";
import { statementCode } from "../services/delegate-custody/numbering";
import { resolveLotScannerInput } from "../../client/src/lib/lotScannerKeyboard";
import { auditReference } from "../services/timestamp-audit/service";
import { approvedSearchText } from "../../shared/audit-search";
import { appendEvent } from "../services/timestamp-audit/store";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const start = new Date("2026-12-31T21:00:00Z");
const end = new Date("2027-12-31T20:59:59.999Z");
const nextYear = new Date("2027-12-31T21:00:00Z");

// MySQL SQL compiled by the actual dialect. Only locking/upsert syntax is
// adapted for this disposable in-memory test. No credentials or app pool.
function fixture() {
  const mem = new DatabaseSync(":memory:");
  const dialect = new MySqlDialect();
  const queries: string[] = [];
  mem.exec(`
    CREATE TABLE document_year_sequences(series TEXT,sequenceYear INTEGER,lastNumber INTEGER, PRIMARY KEY(series,sequenceYear));
    CREATE TABLE purchase_orders(poNumber TEXT UNIQUE);
    CREATE TABLE purchase_order_year_sequences(sequenceYear INTEGER PRIMARY KEY,lastNumber INTEGER);
    CREATE TABLE inventory_lot_number_counter(year INTEGER PRIMARY KEY,lastNumber INTEGER);
    CREATE TABLE pmv2_tasks(taskNumber TEXT UNIQUE,displayNumber TEXT UNIQUE);
    CREATE TABLE tickets(ticketNumber TEXT);
    CREATE TABLE purchase_packages(packageNumber TEXT);
    CREATE TABLE delegate_pricing_bundles(bundleNumber TEXT);
    CREATE TABLE warehouse_receipts(receiptNumber TEXT);
    CREATE TABLE warehouse_returns(returnNumber TEXT);
    CREATE TABLE warehouse_issue_batches(issueNumber TEXT);
    CREATE TABLE delivery_documents(deliveryNumber TEXT);
    CREATE TABLE warehouse_transfers(transferNumber TEXT);
    CREATE TABLE warehouse_transfer_batches(batchNumber TEXT);
    CREATE TABLE inventory_count_operations(operationNumber TEXT);
    CREATE TABLE inventory_settlements(settlementNumber TEXT);
    CREATE TABLE disposal_operations(operationNumber TEXT);
    CREATE TABLE improvement_ideas(requestNumber TEXT);
    CREATE TABLE construction_projects(projectNumber TEXT);
    CREATE TABLE external_maintenance_jobs(id INTEGER PRIMARY KEY,exitDocumentNumber TEXT,returnDocumentNumber TEXT,handoverDocumentNumber TEXT);
    CREATE TABLE operational_issue_orders(id INTEGER PRIMARY KEY,orderNumber TEXT);
  `);
  for (const name of ["purchase_order","ticket","purchase_package","warehouse_issue_batch","delivery",
    "warehouse_transfer","warehouse_transfer_batch","inventory_count","inventory_settlement","disposal"])
    mem.exec("CREATE TABLE " + name + "_number_counter(id INTEGER PRIMARY KEY,year INTEGER)");
  const tx = { async execute(statement: SQL) {
    const { sql, params } = dialect.sqlToQuery(statement);
    queries.push(sql);
    const q = sql.replace(/\s+FOR UPDATE\s*$/i, "")
      .replace("ON DUPLICATE KEY UPDATE lastNumber=lastNumber+1","ON CONFLICT(sequenceYear) DO UPDATE SET lastNumber=lastNumber+1")
      .replace("ON DUPLICATE KEY UPDATE lastNumber=lastNumber","ON CONFLICT(series,sequenceYear) DO NOTHING")
      .replace("ON DUPLICATE KEY UPDATE lastNumber = lastNumber + 1","ON CONFLICT(year) DO UPDATE SET lastNumber=lastNumber+1");
    const prepared = mem.prepare(q);
    if (/^\s*SELECT/i.test(q)) return [prepared.all(...params), []];
    return [{ affectedRows: Number(prepared.run(...params).changes), warningStatus: 0 }, []];
  }};
  let queue: Promise<unknown> = Promise.resolve();
  const db = { transaction<T>(work: (t: typeof tx) => Promise<T>) {
    const result = queue.then(async () => {
      mem.exec("BEGIN");
      try { const n = await work(tx); mem.exec("COMMIT"); return n; }
      catch (e) { mem.exec("ROLLBACK"); throw e; }
    });
    queue = result.catch(() => undefined);
    return result;
  }};
  const issue = (type: DocumentSeries | "LOT" | "PR", date = start) =>
    db.transaction(t => allocateDocumentNumber(t, type, date));
  return { mem, tx, db, queries, issue };
}

describe("annual numbers", () => {
  it("partitions all series at Riyadh midnight and locks each reservation", async () => {
    const { issue, queries, mem } = fixture();
    expect(documentYear(new Date(start.getTime()-1))).toBe(2026);
    for (const prefix of ["PR","LOT","PB","DPB","DFT","MT","EXT-OUT","EXT-RET","EXT-HND","OPR","RCV","RTN",
      "DLV","WIS","DO","CNT","ADJ","TRF","TRB","IMP","PRJ","PM"] as const) {
      expect(await issue(prefix)).toBe(prefix+"-27-001");
      expect(await issue(prefix,end)).toBe(prefix+"-27-002");
      expect(await issue(prefix,nextYear)).toBe(prefix+"-28-001");
    }
    expect(queries.filter(q => q.includes("FOR UPDATE"))).toHaveLength(66);
    expect(statementCode(1,2027,1000)).toBe("D01-27-1000");
    mem.close();
  });
  it("skips old and new numbers, deleted package reservations and no other year's numbers", async () => {
    const { issue, mem } = fixture();
    mem.exec(`
      INSERT INTO purchase_packages VALUES ('PB-2027-00001'),('PB-27-003'),('PB-2027-500000');
      INSERT INTO purchase_package_number_counter VALUES(2,2027),(4,2026);
      INSERT INTO tickets VALUES ('MT-2027-00001-01'),('MT-2027-00002');
      INSERT INTO purchase_orders VALUES ('PR-2027-000001'), ('PR-27-002'), ('PR-2027-690523');
    `);
    expect(await issue("PB")).toBe("PB-27-004");
    expect(await issue("PR")).toBe("PR-27-003");
    expect(await issue("MT")).toBe("MT-27-001");
    expect(await issue("MT")).toBe("MT-27-003");
    expect(mem.prepare("SELECT * FROM purchase_packages").all()).toHaveLength(3);
    mem.close();
  });
  it("walks an occupied range in batches, expands past 999 and preserves LOT reservations", async () => {
    const { mem, issue, queries } = fixture();
    const insert = mem.prepare("INSERT INTO warehouse_receipts VALUES (?)");
    for (let n=1;n<999;n++) insert.run("RCV-2027-"+String(n).padStart(4,"0"));
    expect(await issue("RCV")).toBe("RCV-27-999");
    expect(queries.length).toBeLessThan(16);
    expect(await issue("RCV")).toBe("RCV-27-1000");
    mem.exec("INSERT INTO inventory_lot_number_counter VALUES(2027,99999)");
    expect(await issue("LOT")).toBe("LOT-27-100000");
    expect(() => formatDocumentNumber("MT",2027,0)).toThrow();
    expect(() => formatDocumentNumber("MT",2027,4294967296)).toThrow();
    mem.close();
  });
  it("rolls back with the writer, serializes concurrent calls and refuses a missing table", async () => {
    const { mem, db, issue } = fixture();
    await expect(db.transaction(async t => {
      await allocateDocumentNumber(t,"TRF", start);
      throw Error("posting failed");
    })).rejects.toThrow("posting failed");
    const list = await Promise.all(Array.from({length:24},()=>issue("TRF")));
    expect(new Set(list).size).toBe(24);
    expect(list[0]).toBe("TRF-27-001");
    expect(list[23]).toBe("TRF-27-024");
    expect(await reserveDocumentNumber(db,"DFT")).toMatch(/^DFT-\d{2}-001$/);
    mem.exec("DROP TABLE document_year_sequences");
    await expect(issue("MT")).rejects.toThrow();
    await expect(reserveDocumentNumber(null,"PB")).rejects.toThrow();
    mem.close();
  });
  it("reads old and new scanner, search and timestamp references", () => {
    for (const code of ["LOT-2026-00001","LOT-27-001","LOT-27-1000"])
      expect(resolveLotScannerInput("مخزون",code)).toBe(code);
    for (const code of ["PM-27-001","PM-27-1000","D01-27-001","PR-2027-690523","PB-27-001-1","MT-27-001-01","EXT-OUT-27-001","RCV-27-1000","WIS-27-001"]) {
      expect(auditReference.safeParse(code).success).toBe(true);
      expect(approvedSearchText(code)).toBe(code);
      expect(usageDocumentReference("رقم " + code)).toBe(code);
    }
    expect(auditReference.safeParse("PR-27-01").success).toBe(false);
  });
  it("verifies a compact reference against its own entity even when the suffix differs from its id", async () => {
    const { tx, mem } = fixture();
    mem.exec(`CREATE TABLE timestamp_audit_events(eventId, correlationId, sessionTraceId, actorKind, userId, roleSnapshot,
      category,moduleCode,actionCode,tabCode,entityType,entityId,referenceNumber,outcome,reasonCode,beforeJson,afterJson,
      eventAt,receivedAt,completedAt,durationMs,clockReversed);
      INSERT INTO operational_issue_orders VALUES(989,'OPR-27-003');
      INSERT INTO external_maintenance_jobs VALUES(989,NULL,NULL,'EXT-HND-27-099');`);
    for (const [entityType,referenceNumber] of [["operational_issue","OPR-27-003"],["external_maintenance_job","EXT-HND-27-099"]]) {
      for(const entityId of [989,3]) {
        const event = new Proxy({entityType,entityId,referenceNumber}, { get: (target,key) => Reflect.get(target,key) ?? null });
        expect(await appendEvent(tx, event as any)).toBe("inserted");
      }
    }
    expect(mem.prepare("SELECT referenceNumber FROM timestamp_audit_events ORDER BY rowid").all().map(r=>r.referenceNumber))
      .toEqual(["OPR-27-003",null,"EXT-HND-27-099",null]);
    mem.close();
  });
});
