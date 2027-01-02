import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { externalMaintenanceJobs, users, tickets, ticketItems, purchaseOrders, purchaseOrderItems, ticketStatusHistory, assets } from "../../drizzle/schema";
import { purchaseSpecificationsDatabase } from "./fixtures/purchaseSpecificationsDatabase";
import { hasCurrentExternalDelegateReceipt, canWarehouseReprepareExternalAsset } from "../../shared/externalMaintenanceWorkflow";
import { externalMaintenanceReturnTime } from "../../shared/externalMaintenanceReturnTime";
import { MaintenanceTeamTicketService } from "../maintenance-team-tickets/service";
import { MemoryStore } from "../maintenance-team-tickets/testing/memory-store";
import type { Assignment, Snapshot } from "../../shared/maintenance-team-tickets/model";

const ports = vi.hoisted(() => ({ db: null as any, number: vi.fn() }));
vi.mock("../_core/db/client", () => ({ getDb: async () => ports.db, withTransaction: (work: any) => ports.db.transaction(work) }));
vi.mock("../_core/db/purchase", () => ({ getNextPONumber: () => ports.number() }));
import { prepareExternalMaintenanceJob, decideExternalMaintenanceDelegateReceipt, approveExternalMaintenanceGateExit,
  approveExternalMaintenanceGateEntry, receiveExternalMaintenanceAsset, handoverExternalMaintenanceAsset,
  listExternalMaintenanceJobsForDelegate, listPathCTicketsWaitingWarehousePreparation } from "../_core/db/external-maintenance";

let f: ReturnType<typeof purchaseSpecificationsDatabase>;
const preparation = { ticketId: 10, ticketItemId: 11, purchaseTitle: "إصلاح محرك النافورة", assetName: "المحرك الأصلي",
  assetBeforePhotoUrl: "/photo.jpg", assetBeforeCondition: "لا يعمل", delegateId: 2, warehousePreparedById: 1, warehouseNotes: "يراجع المندوب المواصفات" };
const jobRow = (id: number) => f.memory.prepare("SELECT * FROM external_maintenance_jobs WHERE id=?").get(id) as any;
const count = (table: string) => Number((f.memory.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as any).count);
const decide = (jobId: number, decision: "accept" | "reject" = "accept", expectedRevision = 1, delegateId = 2, reason?: string) =>
  decideExternalMaintenanceDelegateReceipt({ jobId, expectedRevision, decision, delegateId, reason });
const exit = (jobId: number) => approveExternalMaintenanceGateExit({ jobId, gateUserId: 3, carrierName: "المندوب" });

function addColumns(table: any) {
  const name = getTableName(table), existing = f.memory.prepare(`PRAGMA table_info(${name})`).all() as any[];
  const columns = Object.values(getTableColumns(table)) as any[];
  const definition = (column: any) => `\`${column.name}\` ${column.name === "id" ? "INTEGER PRIMARY KEY" : column.dataType === "number" ? "NUMERIC" : "TEXT"}${column.name === "preparationRevision" ? " DEFAULT 0" : ""}`;
  if (!existing.length) f.memory.exec(`CREATE TABLE ${name}(${columns.map(definition).join(",")})`);
  else for (const column of columns) if (!existing.some(value => value.name === column.name)) f.memory.exec(`ALTER TABLE ${name} ADD COLUMN ${definition(column)}`);
}

beforeEach(() => {
  f = purchaseSpecificationsDatabase();
  f.memory.exec("CREATE TABLE document_year_sequences(series TEXT,sequenceYear INTEGER,lastNumber INTEGER,PRIMARY KEY(series,sequenceYear))");
  for (const table of [users, tickets, ticketItems, purchaseOrders, purchaseOrderItems, ticketStatusHistory, assets, externalMaintenanceJobs]) addColumns(table);
  f.memory.exec("CREATE UNIQUE INDEX external_item_once ON external_maintenance_jobs(ticketItemId)");
  // Actual MySQL Drizzle selects/updates run over disposable SQLite; no pool,
  // credentials, environment file or application database client is loaded.
  const driver = { query: async (config: string | { sql: string; rowsAsArray?: boolean }, params: any[] = []) => {
    const statement = typeof config === "string" ? config : config.sql;
    const executable = statement.replace("ON DUPLICATE KEY UPDATE lastNumber=lastNumber","ON CONFLICT(series,sequenceYear) DO NOTHING").replace(/\s+FOR UPDATE\b/gi, "").replace(/\bNOW\(\)/gi, "CURRENT_TIMESTAMP").replace(/\bdefault\b/gi, "NULL");
    const values = params.map(value => value instanceof Date ? value.toISOString().slice(0, 19).replace("T", " ") : value);
    f.queries.push({ sql: statement, params: values });
    const prepared = f.memory.prepare(executable);
    if (/^\s*SELECT/i.test(executable)) { prepared.setReturnArrays(typeof config !== "string" && config.rowsAsArray === true); return [prepared.all(...values), []]; }
    const result = prepared.run(...values);
    return [{ affectedRows: Number(result.changes), insertId: Number(result.lastInsertRowid) }, []];
  } };
  const database: any = drizzle({ client: driver as any });
  database.transaction = (work: any) => f.db.transaction(() => work(database));
  ports.db = database;
  ports.number.mockReset().mockResolvedValue("PR-2026-9999");
  for (const [id, role] of [[1, "warehouse"], [2, "delegate"], [3, "gate_security"], [4, "delegate"], [5, "admin"], [6, "owner"]])
    f.insert("users", { id, role, isActive: 1, name: `User ${id}` });
  f.insert("tickets", { id: 10, ticketNumber: "MT-CORE", title: "العطل", description: "تفاصيل البلاغ", maintenancePath: "C", status: "work_approved" });
  f.insert("ticket_items", { id: 11, ticketId: 10, itemNumber: 1, maintenancePath: "C", status: "work_approved", description: "المواصفات" });
});
afterEach(() => { ports.db = null; f.close(); vi.useRealTimers(); });

describe("External asset delegate receipt uses the same guarded preparation and gate transaction", () => {
  it("gives the assigned delegate manager the same receipt and purchase ownership without allowing a foreign delegate",async()=>{
    f.memory.exec("UPDATE users SET role='delegate_manager' WHERE id=2");
    const prepared=await prepareExternalMaintenanceJob(preparation);
    await expect(decide(prepared.jobId,"accept",1,4)).rejects.toThrow("FORBIDDEN");
    await decide(prepared.jobId,"accept",1,2);
    const result=await exit(prepared.jobId);
    expect(result.job.delegateId).toBe(2);
    expect(f.memory.prepare("SELECT delegateId FROM purchase_order_items").all()).toEqual([expect.objectContaining({delegateId:2})]);
  });
  it("prepares a separate mandatory purchase title, then requires actual delegate receipt before creating one exact-title purchase item", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    expect(jobRow(prepared.jobId)).toMatchObject({ status: "waiting_delegate_receipt", purchaseTitle: preparation.purchaseTitle, assetName: preparation.assetName,
      delegateReceiptStatus: "pending", preparationRevision: 1, delegateReceiptById: null });
    await expect(exit(prepared.jobId)).rejects.toThrow();
    expect(ports.number).not.toHaveBeenCalled(); expect(count("purchase_orders")).toBe(0);
    await decide(prepared.jobId);
    expect(hasCurrentExternalDelegateReceipt(jobRow(prepared.jobId))).toBe(true);
    const created = await exit(prepared.jobId);
    expect(jobRow(prepared.jobId)).toMatchObject({ status: "purchase_cycle", purchaseOrderId: created.purchaseOrderId, delegateReceiptById: 2 });
    expect(f.memory.prepare("SELECT itemName,delegateId,unit FROM purchase_order_items").all()).toEqual([{ itemName: preparation.purchaseTitle, delegateId: 2, unit: "خدمة" }]);
    expect(f.memory.prepare("SELECT ticketId,ticketItemId,status FROM purchase_orders").all()).toEqual([{ ticketId: 10, ticketItemId: 11, status: "pending_estimate" }]);
    expect(ports.number).toHaveBeenCalledTimes(1);
    await expect(exit(prepared.jobId)).rejects.toThrow();
    expect(ports.number).toHaveBeenCalledTimes(1); expect(count("purchase_orders")).toBe(1);
  });

  it.each(["", "   ", "x".repeat(301)])("rejects invalid purchase title %j without saving a preparation", async purchaseTitle => {
    await expect(prepareExternalMaintenanceJob({ ...preparation, purchaseTitle })).rejects.toThrow("EXTERNAL_PURCHASE_TITLE_REQUIRED");
    expect(count("external_maintenance_jobs")).toBe(0); expect(count("audit_logs")).toBe(0);
  });

  it("allows the warehouse to edit while delegate receipt is pending and invalidates the old revision", async () => {
    const first = await prepareExternalMaintenanceJob(preparation);
    expect(canWarehouseReprepareExternalAsset(jobRow(first.jobId))).toBe(true);
    const revised = await prepareExternalMaintenanceJob({ ...preparation, jobId: first.jobId, expectedRevision: 1, purchaseTitle: "سن صفائح المنشار" });
    expect(revised).toMatchObject({ jobId: first.jobId, exitDocumentNumber: first.exitDocumentNumber, preparationRevision: 2 });
    expect(count("external_maintenance_jobs")).toBe(1);
    expect(jobRow(first.jobId)).toMatchObject({ status: "waiting_delegate_receipt", purchaseTitle: "سن صفائح المنشار", delegateReceiptStatus: "pending" });
    await expect(decide(first.jobId, "accept", 1)).rejects.toThrow("CONFLICT");
    await decide(first.jobId, "accept", 2);
    expect(canWarehouseReprepareExternalAsset(jobRow(first.jobId))).toBe(false);
    await expect(prepareExternalMaintenanceJob({ ...preparation, jobId: first.jobId, expectedRevision: 2 })).rejects.toThrow("CONFLICT");
  });

  it("keeps the same job and document after rejection, audits the reason before reassigning and invalidates the previous delegate/revision", async () => {
    const first = await prepareExternalMaintenanceJob(preparation);
    await expect(decide(first.jobId, "reject", 1, 2, " ")).rejects.toThrow("REASON_REQUIRED");
    await decide(first.jobId, "reject", 1, 2, "الأصل لم يُسلّم لي");
    expect(jobRow(first.jobId)).toMatchObject({ status: "waiting_warehouse_preparation", delegateReceiptStatus: "rejected", delegateReceiptReason: "الأصل لم يُسلّم لي" });
    const second = await prepareExternalMaintenanceJob({ ...preparation, jobId: first.jobId, expectedRevision: 1, delegateId: 4, purchaseTitle: "تغيير المحرك" });
    expect(second).toMatchObject({ jobId: first.jobId, exitDocumentNumber: first.exitDocumentNumber, preparationRevision: 2 });
    expect(count("external_maintenance_jobs")).toBe(1);
    expect(jobRow(first.jobId)).toMatchObject({ delegateId: 4, delegateReceiptStatus: "pending", delegateReceiptReason: null, delegateReceiptById: null, delegateReceiptAt: null });
    const audits = f.memory.prepare("SELECT oldValues FROM audit_logs WHERE action='external_preparation_revised'").all() as any[];
    expect(JSON.parse(audits[0].oldValues)).toMatchObject({ delegateId: 2, delegateReceiptReason: "الأصل لم يُسلّم لي", preparationRevision: 1 });
    await expect(decide(first.jobId, "accept", 1, 2)).rejects.toThrow();
    await expect(decide(first.jobId, "accept", 1, 4)).rejects.toThrow("CONFLICT");
    await decide(first.jobId, "accept", 2, 4);
    expect((await listExternalMaintenanceJobsForDelegate(2))).toHaveLength(0);
    expect((await listExternalMaintenanceJobsForDelegate(4))[0].job.id).toBe(first.jobId);
  });

  it.each([4, 5, 6])("does not let another delegate, admin or owner %s impersonate the assigned delegate", async actorId => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await expect(decide(prepared.jobId, "accept", 1, actorId)).rejects.toThrow();
    expect(jobRow(prepared.jobId)).toMatchObject({ status: "waiting_delegate_receipt", delegateReceiptStatus: "pending" });
  });

  it("rechecks active identity, assignment and current parent source for every decision and gate request", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    f.memory.exec("UPDATE users SET isActive=0 WHERE id=2");
    await expect(decide(prepared.jobId)).rejects.toThrow("FORBIDDEN");
    f.memory.exec("UPDATE users SET isActive=1 WHERE id=2; UPDATE ticket_items SET maintenancePath='A' WHERE id=11");
    await expect(decide(prepared.jobId)).rejects.toThrow("TICKET_INVALID");
    f.memory.exec("UPDATE ticket_items SET maintenancePath='C' WHERE id=11");
    await decide(prepared.jobId);
    f.memory.exec("UPDATE ticket_items SET ticketId=99 WHERE id=11");
    await expect(exit(prepared.jobId)).rejects.toThrow("TICKET_INVALID");
    expect(ports.number).not.toHaveBeenCalled();
  });

  it("rejects duplicate initial preparation and repeated/stale decisions without creating another job", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await expect(prepareExternalMaintenanceJob(preparation)).rejects.toThrow("EXTERNAL_JOB_EXISTS");
    const decisions = await Promise.allSettled([decide(prepared.jobId), decide(prepared.jobId)]);
    expect(decisions.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(count("external_maintenance_jobs")).toBe(1);
    expect(count("audit_logs")).toBe(2);
  });

  it("rolls preparation and its audit/history back together when audit persistence fails", async () => {
    f.memory.exec("CREATE TRIGGER fail_external_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
    await expect(prepareExternalMaintenanceJob(preparation)).rejects.toThrow();
    expect(count("external_maintenance_jobs")).toBe(0); expect(count("ticket_status_history")).toBe(0);
  });

  it("rolls a delegate rejection back with its audit/history when either persistence fails", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    f.memory.exec("CREATE TRIGGER fail_external_history BEFORE INSERT ON ticket_status_history BEGIN SELECT RAISE(ABORT,'history unavailable'); END");
    await expect(decide(prepared.jobId, "reject", 1, 2, "لم أستلم")).rejects.toThrow();
    expect(jobRow(prepared.jobId)).toMatchObject({ status: "waiting_delegate_receipt", delegateReceiptStatus: "pending", delegateReceiptReason: null });
    expect(count("audit_logs")).toBe(1);
  });

  it.each(["title", "actor", "time", "revision"])("blocks gate bypass through a forged or stale accepted %s", async kind => {
    const prepared = await prepareExternalMaintenanceJob(preparation); await decide(prepared.jobId);
    if (kind === "title") f.memory.exec("UPDATE external_maintenance_jobs SET purchaseTitle=NULL");
    if (kind === "actor") f.memory.exec("UPDATE external_maintenance_jobs SET delegateReceiptById=4");
    if (kind === "time") f.memory.exec("UPDATE external_maintenance_jobs SET delegateReceiptAt='2000-01-01 00:00:00'");
    if (kind === "revision") f.memory.exec("UPDATE external_maintenance_jobs SET preparationRevision=0");
    await expect(exit(prepared.jobId)).rejects.toThrow("RECEIPT_REQUIRED");
    expect(ports.number).not.toHaveBeenCalled(); expect(count("purchase_orders")).toBe(0);
  });

  it("serializes concurrent initial preparation and gate approvals into one job and one linked purchase order", async () => {
    const attempts = await Promise.allSettled([prepareExternalMaintenanceJob(preparation), prepareExternalMaintenanceJob(preparation)]);
    expect(attempts.map(value => value.status)).toEqual(["fulfilled", "rejected"]);
    const prepared = (attempts[0] as PromiseFulfilledResult<any>).value;
    await decide(prepared.jobId);
    const approvals = await Promise.allSettled([exit(prepared.jobId), exit(prepared.jobId)]);
    expect(approvals.map(value => value.status)).toEqual(["fulfilled", "rejected"]);
    expect(ports.number).toHaveBeenCalledTimes(1);
    expect(count("external_maintenance_jobs")).toBe(1); expect(count("purchase_orders")).toBe(1); expect(count("purchase_order_items")).toBe(1);
  });

  it("rolls the whole gate transition back if its single purchase item cannot be persisted", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation); await decide(prepared.jobId);
    f.memory.exec("CREATE TRIGGER fail_external_po_item BEFORE INSERT ON purchase_order_items BEGIN SELECT RAISE(ABORT,'item unavailable'); END");
    await expect(exit(prepared.jobId)).rejects.toThrow();
    expect(count("purchase_orders")).toBe(0); expect(count("purchase_order_items")).toBe(0);
    expect(jobRow(prepared.jobId)).toMatchObject({ status: "waiting_gate_exit", purchaseOrderId: null, delegateReceiptStatus: "accepted", gateExitApprovedAt: null });
    f.memory.exec("DROP TRIGGER fail_external_po_item");
    await exit(prepared.jobId);
    expect(count("purchase_orders")).toBe(1); expect(count("purchase_order_items")).toBe(1);
  });

  it.each([
    { siteId: 7, sectionId: 14 },
    { siteId: 7, sectionId: null },
    { siteId: null, sectionId: null },
  ])("copies the ticket location at gate exit only to the new order and service line (%j)", async location => {
    f.insert("purchase_orders", { id: 80, poNumber: "PR-OLD", ticketId: 10, siteId: 3, sectionId: 9 });
    f.insert("purchase_order_items", { id: 81, purchaseOrderId: 80, itemName: "خدمة سابقة", siteId: 3, sectionId: 9 });
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await decide(prepared.jobId);
    f.memory.prepare("UPDATE tickets SET siteId=?, sectionId=? WHERE id=10").run(location.siteId, location.sectionId);
    const { purchaseOrderId } = await exit(prepared.jobId);
    const expected = [{ id: 80, siteId: 3, sectionId: 9 }, { id: purchaseOrderId, ...location }];
    expect(f.memory.prepare("SELECT id, siteId, sectionId FROM purchase_orders ORDER BY id").all()).toEqual(expected);
    expect(f.memory.prepare("SELECT purchaseOrderId AS id, siteId, sectionId FROM purchase_order_items ORDER BY purchaseOrderId").all()).toEqual(expected);
  });

  it("preserves the independent second ticket item and does not replace the first item's ticket status", async () => {
    f.memory.exec("UPDATE tickets SET siteId=7, sectionId=14 WHERE id=10");
    f.insert("ticket_items", { id: 12, ticketId: 10, itemNumber: 2, maintenancePath: "C", status: "work_approved", description: "  عطل المحرك في البند الثاني  " });
    const prepared = await prepareExternalMaintenanceJob({ ...preparation, ticketItemId: 12 });
    expect((await listExternalMaintenanceJobsForDelegate(2))[0].ticketDescription).toBe("  عطل المحرك في البند الثاني  ");
    await decide(prepared.jobId); await exit(prepared.jobId);
    expect(f.memory.prepare("SELECT ticketItemId, siteId, sectionId FROM purchase_orders").get()).toEqual({ ticketItemId: 12, siteId: 7, sectionId: 14 });
    expect(f.memory.prepare("SELECT siteId, sectionId FROM purchase_order_items").get()).toEqual({ siteId: 7, sectionId: 14 });
    expect(f.memory.prepare("SELECT status FROM tickets WHERE id=10").get()).toEqual({ status: "work_approved" });
    expect(f.memory.prepare("SELECT status FROM ticket_items WHERE id=11").get()).toEqual({ status: "work_approved" });
    expect(f.memory.prepare("SELECT status FROM ticket_items WHERE id=12").get()).toEqual({ status: "out_for_repair" });
  });

  it("keeps rejected and accepted pre-gate cards in the assigned delegate list, and drops a post-gate job", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await decide(prepared.jobId, "reject", 1, 2, "لم أستلم");
    expect((await listExternalMaintenanceJobsForDelegate(2))[0].job.status).toBe("waiting_warehouse_preparation");
    await prepareExternalMaintenanceJob({ ...preparation, jobId: prepared.jobId, expectedRevision: 1 });
    await decide(prepared.jobId, "accept", 2);
    expect((await listExternalMaintenanceJobsForDelegate(2))[0].job.status).toBe("waiting_gate_exit");
    await expect(prepareExternalMaintenanceJob({ ...preparation, jobId: prepared.jobId, expectedRevision: 2 })).rejects.toThrow("CONFLICT");
    await exit(prepared.jobId);
    expect(await listExternalMaintenanceJobsForDelegate(2)).toEqual([]);
  });

  it("reprepares a legacy NULL-item gate job explicitly while preserving its identity/document and denying duplicate creation", async () => {
    f.insert("external_maintenance_jobs", { id: 70, ticketId: 10, ticketItemId: null, status: "waiting_gate_exit", delegateId: 2, preparationRevision: 0, exitDocumentNumber: "EXT-OUT-OLD" });
    expect(await listPathCTicketsWaitingWarehousePreparation()).toEqual([]);
    await expect(prepareExternalMaintenanceJob(preparation)).rejects.toThrow("EXTERNAL_JOB_EXISTS");
    await expect(exit(70)).rejects.toThrow("RECEIPT_REQUIRED");
    expect(ports.number).not.toHaveBeenCalled();
    const revised = await prepareExternalMaintenanceJob({ ...preparation, jobId: 70, expectedRevision: 0 });
    expect(revised).toMatchObject({ jobId: 70, exitDocumentNumber: "EXT-OUT-OLD", preparationRevision: 1 });
    expect(jobRow(70).ticketItemId).toBeNull();
    await decide(70); await exit(70);
    expect(count("external_maintenance_jobs")).toBe(1);
  });

  it("loads only assigned current pre-purchase jobs with one bounded join and no cross-request permission cache", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    const template = jobRow(prepared.jobId);
    for (let id = 100; id < 1100; id++) f.insert("external_maintenance_jobs", { ...template, id, ticketItemId: null, delegateId: id % 2 ? 2 : 4 });
    const before = f.queries.length;
    const rows = await listExternalMaintenanceJobsForDelegate(2);
    expect(rows).toHaveLength(501); expect(rows.every(row => Number(row.job.delegateId) === 2)).toBe(true);
    expect(rows.find(row => row.job.id === prepared.jobId)).toHaveProperty("ticketDescription", "المواصفات");
    expect(f.queries.slice(before)).toHaveLength(1);
    f.memory.exec("UPDATE users SET isActive=0 WHERE id=2");
    expect(await listExternalMaintenanceJobsForDelegate(2)).toEqual([]);
    expect(f.queries.slice(before)).toHaveLength(2);
    f.memory.exec("UPDATE users SET isActive=1 WHERE id=2; UPDATE tickets SET maintenancePath='A' WHERE id=10");
    const itemOnly = await listExternalMaintenanceJobsForDelegate(2);
    expect(itemOnly.map(row => row.job.id)).toEqual([prepared.jobId]);
    f.memory.exec("DELETE FROM ticket_items WHERE id=11");
    expect(await listExternalMaintenanceJobsForDelegate(2)).toEqual([]);
  });

  it("uses the actual gate-entry timestamp to freeze delay while warehouse receipt remains a separate existing transition", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-04T08:00:00Z"));
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await decide(prepared.jobId);
    const created = await exit(prepared.jobId);
    expect(jobRow(prepared.jobId).gateExitApprovedAt).toBe("2026-11-04 08:00:00");
    // The existing delegate purchase/return-ready transition has completed.
    f.memory.exec(`UPDATE external_maintenance_jobs SET status='waiting_gate_entry',expectedReturnDate='2026-11-05';
      UPDATE purchase_order_items SET status='purchased'; UPDATE purchase_orders SET status='purchased';`);
    vi.setSystemTime(new Date("2026-11-07T22:10:00Z")); // 8 November in Riyadh.
    const receipt = { jobId: prepared.jobId, warehouseUserId: 1, assetAfterReturnPhotoUrl: "/after.jpg", returnCondition: "تم الإصلاح" };
    await expect(receiveExternalMaintenanceAsset(receipt)).rejects.toThrow("INVALID_RECEIPT_STAGE");
    expect(externalMaintenanceReturnTime(jobRow(prepared.jobId))).toMatchObject({ state: "late", days: 3, frozen: false });
    await approveExternalMaintenanceGateEntry({ jobId: prepared.jobId, gateUserId: 3, carrierName: "المندوب" });
    const entered = jobRow(prepared.jobId);
    expect(entered).toMatchObject({ status: "waiting_warehouse_receipt", gateEntryApprovedAt: "2026-11-07 22:10:00", warehouseReceivedAt: null });
    expect(externalMaintenanceReturnTime(entered, new Date("2026-12-01T00:00:00Z"))).toMatchObject({ state: "late", days: 3, frozen: true });
    expect(f.memory.prepare("SELECT status FROM purchase_order_items").get()).toEqual({ status: "purchased" });
    vi.setSystemTime(new Date("2026-11-10T05:00:00Z"));
    await receiveExternalMaintenanceAsset(receipt);
    const received = jobRow(prepared.jobId);
    expect(received).toMatchObject({ status: "waiting_technician_handover", warehouseReceivedAt: "2026-11-10 05:00:00", assetAfterReturnPhotoUrl: "/after.jpg" });
    expect(externalMaintenanceReturnTime(received, new Date("2026-12-01T00:00:00Z"))).toMatchObject({ state: "late", days: 3, frozen: true });
    expect(f.memory.prepare("SELECT status FROM purchase_orders WHERE id=?").get(created.purchaseOrderId)).toEqual({ status: "received" });
    expect(f.memory.prepare("SELECT status FROM purchase_order_items").get()).toEqual({ status: "delivered_to_warehouse" });
    expect(f.memory.prepare("SELECT status FROM tickets WHERE id=10").get()).toEqual({ status: "out_for_repair" });
    expect(count("external_maintenance_jobs")).toBe(1); expect(count("purchase_orders")).toBe(1);
  });

  it("does not mark warehouse receipt complete if the existing purchase receipt write rolls back", async () => {
    const prepared = await prepareExternalMaintenanceJob(preparation);
    await decide(prepared.jobId); await exit(prepared.jobId);
    f.memory.exec("UPDATE external_maintenance_jobs SET status='waiting_gate_entry',expectedReturnDate='2026-11-05'");
    await approveExternalMaintenanceGateEntry({ jobId: prepared.jobId, gateUserId: 3, carrierName: "المندوب" });
    const entered = jobRow(prepared.jobId);
    f.memory.exec("CREATE TRIGGER fail_external_return BEFORE UPDATE ON purchase_order_items BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END");
    await expect(receiveExternalMaintenanceAsset({ jobId: prepared.jobId, warehouseUserId: 1, assetAfterReturnPhotoUrl: "/after.jpg", returnCondition: "عاد" })).rejects.toMatchObject({ cause: { message: expect.stringContaining("receipt unavailable") } });
    const stillActive = jobRow(prepared.jobId);
    expect(stillActive).toMatchObject({ status: "waiting_warehouse_receipt", warehouseReceivedAt: null, returnDocumentNumber: null, gateEntryApprovedAt: entered.gateEntryApprovedAt });
    expect(externalMaintenanceReturnTime(stillActive).frozen).toBe(true);
    expect(f.memory.prepare("SELECT status FROM purchase_orders").get()).toEqual({ status: "pending_estimate" });
  });
});


describe("External reinstall handover confirms an outside-team technician without changing assignment", () => {
  const handover = (actualRecipientId = 7, confirmOutsideTeam?: boolean, warehouseUserId = 1) =>
    handoverExternalMaintenanceAsset({ jobId: 70, warehouseUserId, actualRecipientId, confirmOutsideTeam, notes: "تسليم لإعادة التركيب" });
  const unchanged = () => {
    expect(jobRow(70)).toMatchObject({ status: "waiting_technician_handover", assignedTechnicianId: 7, actualRecipientId: null, handoverAt: null, handoverDocumentNumber: null });
    expect(f.memory.prepare("SELECT status,assignedToId FROM tickets WHERE id=10").get()).toEqual({ status: "out_for_repair", assignedToId: 7 });
    expect(f.memory.prepare("SELECT status,assignedToId FROM ticket_items WHERE id=11").get()).toEqual({ status: "out_for_repair", assignedToId: 7 });
    expect(f.memory.prepare("SELECT status,deliveredToId FROM purchase_order_items WHERE id=81").get()).toEqual({ status: "delivered_to_warehouse", deliveredToId: null });
    expect(count("ticket_status_history")).toBe(0);
    expect(count("ticket_team_actions")).toBe(0);
    expect(count("audit_logs")).toBe(0);
  };
  const assignmentUnchanged = (stage = "external_in_progress", revision = 3) => {
    expect(f.memory.prepare("SELECT id,teamId,ticketId,ticketItemId,warehouseId,responsibleManagerId FROM ticket_team_assignments WHERE id=300").get()).toEqual({ id: 300, teamId: 200, ticketId: 10, ticketItemId: 11, warehouseId: 20, responsibleManagerId: 5 });
    expect(f.memory.prepare("SELECT stage,revision,outcome,materialRound FROM ticket_team_assignments WHERE id=300").get()).toEqual({ stage, revision, outcome: "external", materialRound: 2 });
    expect(f.memory.prepare("SELECT assignedToId FROM tickets WHERE id=10").get()).toEqual({ assignedToId: 7 });
    expect(f.memory.prepare("SELECT assignedToId FROM ticket_items WHERE id=11").get()).toEqual({ assignedToId: 7 });
  };

  beforeEach(() => {
    f.memory.exec(`CREATE TABLE maintenance_teams(id INTEGER PRIMARY KEY,isActive INTEGER);
      CREATE TABLE maintenance_team_members(id INTEGER PRIMARY KEY,teamId INTEGER,userId INTEGER,isActive INTEGER);
      CREATE TABLE ticket_team_assignments(id INTEGER PRIMARY KEY,teamId INTEGER,ticketId INTEGER,ticketItemId INTEGER,warehouseId INTEGER,responsibleManagerId INTEGER,stage TEXT,revision INTEGER,outcome TEXT,materialRound INTEGER);
      CREATE TABLE ticket_team_actions(id INTEGER PRIMARY KEY,assignmentId INTEGER,actorId INTEGER,kind TEXT,note TEXT,revision INTEGER,operationKey TEXT UNIQUE,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(assignmentId,revision));`);
    for (const [id, role, isActive] of [[7, "technician", 1], [8, "technician", 1], [9, "technician", 0], [10, "supervisor", 1]])
      f.insert("users", { id, role, isActive, name: `Recipient ${id}` });
    f.insert("maintenance_teams", { id: 200, isActive: 1 });
    f.insert("maintenance_team_members", { id: 201, teamId: 200, userId: 7, isActive: 1 });
    f.insert("ticket_team_assignments", { id: 300, teamId: 200, ticketId: 10, ticketItemId: 11, warehouseId: 20, responsibleManagerId: 5, stage: "external_in_progress", revision: 3, outcome: "external", materialRound: 2 });
    f.memory.exec("UPDATE tickets SET workflowModel='sub_ticket',status='out_for_repair',assignedToId=7 WHERE id=10; UPDATE ticket_items SET status='out_for_repair',assignedToId=7 WHERE id=11");
    f.insert("purchase_orders", { id: 80, poNumber: "PR-HANDOVER", status: "received", requestedById: 1, ticketId: 10, ticketItemId: 11 });
    f.insert("purchase_order_items", { id: 81, purchaseOrderId: 80, itemName: "إصلاح الأصل", quantity: 1, unit: "خدمة", status: "delivered_to_warehouse" });
    f.insert("external_maintenance_jobs", { id: 70, ticketId: 10, ticketItemId: 11, purchaseOrderId: 80, status: "waiting_technician_handover", assignedTechnicianId: 7 });
  });

  it("hands over to an active member directly and retains the existing handover/status flow", async () => {
    const result = await handover();
    expect(result).toMatchObject({ outsideTeamHandover: false, handoverDocumentNumber: expect.stringMatching(/^EXT-HND-/) });
    expect(jobRow(70)).toMatchObject({ status: "delivered_for_reinstall", assignedTechnicianId: 7, actualRecipientId: 7, handoverById: 1 });
    expect(f.memory.prepare("SELECT status,deliveredToId,deliveredQuantity FROM purchase_order_items WHERE id=81").get()).toEqual({ status: "delivered_to_requester", deliveredToId: 7, deliveredQuantity: 1 });
    expect(f.memory.prepare("SELECT status FROM tickets WHERE id=10").get()).toEqual({ status: "received_warehouse" });
    expect(count("ticket_status_history")).toBe(1);
    expect(count("ticket_team_actions")).toBe(0);
    expect(count("audit_logs")).toBe(0);
    assignmentUnchanged();
  });

  it("requires explicit confirmation for an outside technician and leaves all state unchanged when cancelled", async () => {
    await expect(handover(8)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    unchanged(); assignmentUnchanged();
    await expect(handover(8, false)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    unchanged();
  });

  it("hands over once after outside-team confirmation, records the chosen recipient and preserves the assigned team", async () => {
    await expect(handover(8)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    const result = await handover(8, true);
    expect(result).toMatchObject({ outsideTeamHandover: true });
    expect(jobRow(70)).toMatchObject({ status: "delivered_for_reinstall", assignedTechnicianId: 8, actualRecipientId: 8, handoverById: 1 });
    expect(f.memory.prepare("SELECT deliveredToId FROM purchase_order_items WHERE id=81").get()).toEqual({ deliveredToId: 8 });
    assignmentUnchanged("reinstall_required", 4);
    expect(f.memory.prepare("SELECT assignmentId,actorId,kind,revision FROM ticket_team_actions").all()).toEqual([{ assignmentId: 300, actorId: 1, kind: "external_handover", revision: 4 }]);
    const audit = f.memory.prepare("SELECT action,entityType,entityId,oldValues,newValues FROM audit_logs").get() as any;
    expect(audit).toMatchObject({ action: "ticket_team_external_handover", entityType: "ticket_team_assignment", entityId: 300 });
    expect(JSON.parse(audit.oldValues)).toMatchObject({ stage: "external_in_progress", revision: 3 });
    expect(JSON.parse(audit.newValues)).toMatchObject({ stage: "reinstall_required", revision: 4 });
    await expect(handover(8, true)).rejects.toThrow("EXTERNAL_JOB_INVALID_HANDOVER_STAGE");
    expect(count("ticket_status_history")).toBe(1);
  });

  it.each([9, 10, 999])("does not let confirmation authorize inactive, non-technician or missing team recipient %s", async id => {
    await expect(handover(id, true)).rejects.toThrow("EXTERNAL_HANDOVER_RECIPIENT_INVALID");
    unchanged(); assignmentUnchanged();
  });

  it("rechecks recipient activity after a previous confirmation request", async () => {
    await expect(handover(8)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    f.memory.exec("UPDATE users SET isActive=0 WHERE id=8");
    await expect(handover(8, true)).rejects.toThrow("EXTERNAL_HANDOVER_RECIPIENT_INVALID");
    unchanged();
  });

  it("rechecks team membership rather than carrying eligibility across requests", async () => {
    f.memory.exec("UPDATE maintenance_team_members SET isActive=0 WHERE userId=7");
    await expect(handover(7)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    unchanged();
    f.memory.exec("UPDATE maintenance_team_members SET isActive=1 WHERE userId=7");
    expect(await handover(7)).toMatchObject({ outsideTeamHandover: false });
  });

  it.each([1, 5, 6])("keeps warehouse, admin and owner actor %s authorized", async actorId => {
    expect(await handover(8, true, actorId)).toMatchObject({ outsideTeamHandover: true });
    expect(jobRow(70).handoverById).toBe(actorId);
  });

  it.each([2, 3, 7])("does not let actor %s bypass the warehouse role guard with outside-team confirmation", async actorId => {
    await expect(handover(8, true, actorId)).rejects.toThrow("EXTERNAL_ACTOR_FORBIDDEN");
    unchanged();
  });

  it("rechecks an inactive warehouse actor at the write boundary", async () => {
    f.memory.exec("UPDATE users SET isActive=0 WHERE id=1");
    await expect(handover(8, true)).rejects.toThrow("EXTERNAL_ACTOR_FORBIDDEN");
    unchanged();
  });

  it("does not let confirmation skip warehouse receipt or another current workflow stage", async () => {
    f.memory.exec("UPDATE external_maintenance_jobs SET status='waiting_warehouse_receipt' WHERE id=70");
    await expect(handover(8, true)).rejects.toThrow("EXTERNAL_JOB_INVALID_HANDOVER_STAGE");
    expect(jobRow(70)).toMatchObject({ status: "waiting_warehouse_receipt", actualRecipientId: null, handoverAt: null });
    expect(count("ticket_status_history")).toBe(0);
  });

  it("preserves legacy non-team handover recipient roles without applying a team confirmation", async () => {
    f.memory.exec("UPDATE tickets SET workflowModel=NULL WHERE id=10; DELETE FROM ticket_team_assignments");
    expect(await handover(10)).toMatchObject({ outsideTeamHandover: false });
    expect(jobRow(70)).toMatchObject({ status: "delivered_for_reinstall", assignedTechnicianId: 7, actualRecipientId: 10 });
  });

  it("uses the current assignment revision when confirmation follows an earlier warning", async () => {
    await expect(handover(8)).rejects.toThrow("EXTERNAL_HANDOVER_OUTSIDE_TEAM_CONFIRMATION_REQUIRED");
    f.memory.exec("UPDATE ticket_team_assignments SET revision=14 WHERE id=300");
    await handover(8, true);
    assignmentUnchanged("reinstall_required", 15);
    expect(f.memory.prepare("SELECT revision FROM ticket_team_actions").get()).toEqual({ revision: 15 });
  });

  it("does not bridge a confirmed handover over an incompatible team workflow stage", async () => {
    f.memory.exec("UPDATE ticket_team_assignments SET stage='awaiting_review' WHERE id=300");
    await expect(handover(8, true)).rejects.toThrow("EXTERNAL_HANDOVER_TEAM_CONFLICT");
    unchanged(); assignmentUnchanged("awaiting_review");
  });

  it("leaves the existing team-window transaction path responsible for its own transition", async () => {
    await ports.db.transaction((tx: any) => handoverExternalMaintenanceAsset({ jobId: 70, warehouseUserId: 1, actualRecipientId: 7 }, tx));
    expect(jobRow(70)).toMatchObject({ status: "delivered_for_reinstall", actualRecipientId: 7 });
    assignmentUnchanged();
    expect(count("ticket_team_actions")).toBe(0);
    expect(count("audit_logs")).toBe(0);
  });

  it("unlocks the original team's resume action without granting execution membership to the outside custodian", async () => {
    await handover(8, true);
    const stored = f.memory.prepare("SELECT * FROM ticket_team_assignments WHERE id=300").get() as any;
    const location = { siteId: 1, sectionId: 2 };
    const assignment: Assignment = { ...stored, ticketNumber: "MT-CORE", title: "إعادة تركيب الأصل", location, assignedById: 1 };
    const snapshot: Snapshot = {
      users: (f.memory.prepare("SELECT * FROM users").all() as any[]).map(u => ({ id: u.id, name: u.name, role: u.role, active: u.isActive === 1 })),
      teams: [{ id: 200, name: "الفريق الأصلي", warehouseId: 20, active: true, createdById: 1, updatedById: 1 }],
      memberships: [{ teamId: 200, userId: 7, active: true, joinedAt: "2026-11-01", leftAt: null, updatedById: 1 }],
      assignments: [assignment],
      tickets: [{ ticketId: 10, ticketItemId: 11, ticketNumber: "MT-CORE", title: "العطل", location, responsibleManagerId: 5, closed: false, assignmentMode: "team", assignedToId: 7 }],
      actions: (f.memory.prepare("SELECT * FROM ticket_team_actions").all() as any[]).map(action => ({ ...action, at: action.createdAt })),
      warehouses: [], catalog: [], locations: [location], needs: [], deliveries: [], supplies: [], returns: [], operations: [], nextId: 1000,
    };
    const domain = new MaintenanceTeamTicketService(new MemoryStore(snapshot, []));
    const command = { assignmentId: 300, expectedRevision: stored.revision, operationKey: "resume-after-external-custody" };
    expect((await domain.read(8)).assignments).toEqual([]);
    await expect(domain.startExecution(8, command, true)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await domain.read(7)).assignments[0].stage).toBe("reinstall_required");
    await expect(domain.startExecution(7, command, true)).resolves.toMatchObject({ stage: "reinstall_required" });
    expect(f.memory.prepare("SELECT userId FROM maintenance_team_members WHERE teamId=200 AND isActive=1").all()).toEqual([{ userId: 7 }]);
  });

  it("rolls custody, purchase status and team revision back when the bridge action cannot be saved", async () => {
    f.memory.exec("CREATE TRIGGER fail_handover_team_action BEFORE INSERT ON ticket_team_actions BEGIN SELECT RAISE(ABORT,'team action unavailable'); END");
    await expect(handover(8, true)).rejects.toThrow();
    unchanged(); assignmentUnchanged();
  });

  it("rolls the confirmed outside-team handover back if its history cannot be saved", async () => {
    f.memory.exec("CREATE TRIGGER fail_handover_history BEFORE INSERT ON ticket_status_history BEGIN SELECT RAISE(ABORT,'handover history unavailable'); END");
    await expect(handover(8, true)).rejects.toThrow();
    unchanged(); assignmentUnchanged();
  });
});
