import { usageReference } from "../../../shared/document-reference";
import { randomUUID } from "node:crypto";
import { approvedSearchText, searchVisibilityDays } from "../../../shared/audit-search";
import { uiEventId } from "../../../shared/interface-timestamps";
import { interfacePage } from "../timestamp-audit/pages";
import { beginInterfaceEvent, interfaceAuditEnabled, searchAuditEnabled } from "../timestamp-audit/interface";
import { TRPCError } from "@trpc/server";
import { sql, type SQL } from "drizzle-orm";
import { canRoleAccessPath } from "../../../shared/roles";
import {
  activeSystemUsageActor, canAccessSystemUsage, systemUsageDayWindow,
  systemUsageRecordInput, systemUsageSummaryInput, systemUsageTimelineInput,
  type SystemUsageActor, type SystemUsageEvent, type SystemUsageKind, type SystemUsageOutcome,
  type SystemUsageRecordInput, type SystemUsageSummaryInput, type SystemUsageTimelineInput,
  type SystemUsageSummary, type SystemUsageTimeline,
} from "../../../shared/system-usage";

export interface SystemUsageDatabase { execute(query: SQL): Promise<any> }
export type SystemUsageDependencies = {
  getDb(): Promise<SystemUsageDatabase | null>;
  enabled?(): boolean;
  now?(): number;
  onError?(reason: string): void;
};
export type SystemUsageOperation = { deletedOrderNumber?: string; rpcPath: string; pagePath?: string; outcome: SystemUsageOutcome };
type PendingEvent = { acceptedTrace?: () => void; eventId: string; actor: SystemUsageActor; kind: SystemUsageKind; source: "client" | "server";
  path: string | null; title: string | null; reference: string | null; rpcPath: string | null; outcome: SystemUsageOutcome | null; at: number };
const actorMetadata = (actor: SystemUsageActor): SystemUsageActor => ({ id: actor.id, role: actor.role, isActive: actor.isActive });
const PAGE_PATH = /^\/[A-Za-z0-9_/-]*$/;
const OMIT_RPC = /^(auth|systemUsage|notifications|translation|push|audit|ai|analytics)(?:\.|$)/;
const MAX_QUEUE = 200;
const INSERT_BATCH = 20;
const denied = () => new TRPCError({ code: "FORBIDDEN", message: "متابعة استخدام النظام متاحة للمالك ومدير النظام فقط" });
const unavailable = () => new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر تحميل متابعة استخدام النظام. يرجى المحاولة مجددًا" });
export const systemUsageTrackingEnabled = () => process.env.SYSTEM_USAGE_TRACKING_ENABLED === "true";
const utcSql = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
function iso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const raw = value instanceof Date ? value.toISOString() : String(value);
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw;
  const at = Date.parse(normalized);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
async function rows(db: SystemUsageDatabase, query: SQL): Promise<any[]> {
  const [value] = await db.execute(query);
  if (!Array.isArray(value)) throw new Error("Invalid system usage database response");
  return value;
}
/** Human labels only: never store form values, search text, URLs or credential fragments. */
export function safeSystemUsageText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 120 || /https?:\/\/|(?:password|authorization|bearer|token|secret|api[_-]?key|cookie|nonce)\s*[:=]/i.test(clean)) return null;
  return clean;
}
export function safeSystemUsageReference(value: unknown): string | null {
  return typeof value === "string" && value.length <= 120 && usageReference.test(value) ? value.toUpperCase() : null;
}
export function safeSystemUsagePath(value: unknown): string | null {
  return typeof value === "string" && value.length <= 220 && PAGE_PATH.test(value) && !value.includes("//") ? value : null;
}
function operationPage(rpcPath: string): string | null {
  const namespace = rpcPath.split(".")[0];
  const pages: Record<string, string> = { tickets: "/tickets", purchaseOrders: "/purchase-orders", purchasePackages: "/purchase-orders",
    delegatePricingBundles: "/delegate-pricing-bundles", operationalIssues: "/operational-issues", improvementIdeas: "/improvement-ideas",
    externalMaintenance: "/external-maintenance", inventory: "/inventory", inventoryCount: "/inventory-operations", warehouse: "/inventory",
    warehouseReceipts: "/warehouse/receive", warehouseReceiptsV2: "/warehouse/receive-v2", supplierReturns: "/returns-center",
    pmv2: "/scheduled-maintenance", maintenanceTeams: "/maintenance-teams", ticketTeamAssignments: "/maintenance-team-tickets",
    ticketTeamExecution: "/maintenance-team-tickets", catalog: "/catalog", users: "/users", sites: "/sites", sections: "/sections",
    assets: "/assets", centerCategories: "/center-categories", purchaseCategories: "/purchase-categories", construction: "/construction" };
  return pages[namespace] ?? null;
}
function event(row: any): SystemUsageEvent {
  return { id: Number(row.id), at: iso(row.occurredAt)!, kind: row.kind, source: row.source,
    path: row.path ?? null, title: row.title ?? null, reference: row.reference ?? null, rpcPath: row.rpcPath ?? null, outcome: row.outcome ?? null };
}
// DATETIME stores explicit UTC text. CAST keeps mysql2 from interpreting it in the host timezone.
const eventColumns = sql`e.id,e.userId,e.kind,e.source,e.path,e.title,e.reference,e.rpcPath,e.outcome,CAST(e.occurredAt AS CHAR) AS occurredAt`;
export function createSystemUsageService(deps: SystemUsageDependencies) {
  const enabled = deps.enabled ?? systemUsageTrackingEnabled;
  const now = deps.now ?? Date.now;
  const pending: PendingEvent[] = [];
  let draining: Promise<void> | null = null;
  const limits = new Map<number, { start: number; count: number }>();
  async function database() {
    try {
      const db = await deps.getDb();
      if (!db) throw unavailable();
      return db;
    } catch { throw unavailable(); }
  }
  async function currentViewer(actor: SystemUsageActor) {
    if (!canAccessSystemUsage(actor)) throw denied();
    const db = await database();
    let person: any;
    try { [person] = await rows(db, sql`SELECT id,role,isActive FROM users WHERE id=${actor.id} LIMIT 1`); }
    catch { throw unavailable(); }
    if (!person || Number(person.id) !== actor.id || Number(person.isActive) !== 1 || person.role !== actor.role || !canAccessSystemUsage({ ...person, id: Number(person.id), isActive: Number(person.isActive) })) throw denied();
    return db;
  }
  async function insert(db: SystemUsageDatabase, batch: PendingEvent[]): Promise<number> {
    if (!batch.length) return 0;
    const ids = Array.from(new Set(batch.map(value => value.actor.id)));
    const people = await rows(db, sql`SELECT id,role,isActive FROM users WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`,`)})`);
    const current = new Map(people.map(person => [Number(person.id), person]));
    const authorized = batch.filter(value => {
      const actor = current.get(value.actor.id);
      return actor && Number(actor.isActive) === 1 && actor.role === value.actor.role &&
        (value.source !== "client" || (value.path && canRoleAccessPath(actor.role, value.path)));
    });
    if (!authorized.length) return 0;
    const [result] = await db.execute(sql`INSERT IGNORE INTO system_usage_events
      (eventId,userId,roleSnapshot,kind,source,path,title,reference,rpcPath,outcome,occurredAt) VALUES
      ${sql.join(authorized.map(value => sql`(${value.eventId},${value.actor.id},${current.get(value.actor.id)!.role},${value.kind},${value.source},${value.path},${value.title},${value.reference},${value.rpcPath},${value.outcome},${utcSql(value.at)})`), sql`,`)}`);
    const accepted = Number(result?.affectedRows ?? 0);
    // INSERT IGNORE does not identify skipped rows. Never replay a duplicate as a new gesture.
    if (accepted === authorized.length) {
      for (const value of authorized) value.acceptedTrace?.();
    }
    return accepted;
  }
  function signal(reason: string) { try { deps.onError?.(reason); } catch {} }
  async function drain() {
    while (pending.length) {
      const batch = pending.splice(0, INSERT_BATCH);
      if (!enabled()) continue;
      try { await insert(await database(), batch); } catch { signal("system_usage_write_failed"); }
    }
  }
  function enqueue(value: PendingEvent) {
    if (!enabled() || !activeSystemUsageActor(value.actor)) return;
    if (pending.length >= MAX_QUEUE) { signal("system_usage_queue_full"); return; }
    pending.push(value);
    if (!draining) draining = Promise.resolve().then(drain).finally(() => { draining = null; });
  }
  async function flush() { while (draining) await draining; }
  function recordLogin(actor: SystemUsageActor, at?: number | Date) {
    if (!enabled() || !activeSystemUsageActor(actor)) return;
    const timestamp = at instanceof Date ? at.getTime() : at ?? now();
    if (!Number.isFinite(timestamp)) return;
    enqueue({ eventId: randomUUID(), actor: actorMetadata(actor), kind: "login", source: "server", path: "/login", title: null, reference: null, rpcPath: "auth.login", outcome: "success", at: timestamp });
  }
  function recordOperation(actor: SystemUsageActor, operation: SystemUsageOperation) {
    if (!enabled() || !activeSystemUsageActor(actor) || !/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*){1,5}$/.test(operation.rpcPath) || OMIT_RPC.test(operation.rpcPath)) return;
    const outcome = ["success", "failure", "not_completed"].includes(operation.outcome) ? operation.outcome : "failure";
    enqueue({ eventId: randomUUID(), actor: actorMetadata(actor), kind: "operation", source: "server", path: safeSystemUsagePath(operation.pagePath) ?? operationPage(operation.rpcPath),
      title: null, reference: operation.rpcPath === "purchaseOrders.delete" && outcome === "success"
        ? safeSystemUsageReference(operation.deletedOrderNumber) : null, rpcPath: operation.rpcPath, outcome, at: now() });
  }
  async function record(actor: SystemUsageActor, raw: SystemUsageRecordInput) {
    const input = systemUsageRecordInput.parse(raw);
    if (!enabled()) return { enabled: false, accepted: 0 };
    if (!activeSystemUsageActor(actor)) return { enabled: true, accepted: 0 };
    const timestamp = now();
    const limit = limits.get(actor.id);
    const window = limit && timestamp >= limit.start && timestamp - limit.start < 60000 ? limit : { start: timestamp, count: 0 };
    if (window.count + input.events.length > 120) return { enabled: true, accepted: 0 };
    window.count += input.events.length; limits.set(actor.id, window);
    if (limits.size > 2048) limits.delete(limits.keys().next().value!);
    const unique = new Set<string>();
    const batch: PendingEvent[] = input.events.filter(value => !unique.has(value.eventId) && !!unique.add(value.eventId)).map(value => ({
      acceptedTrace: value.trace ? beginInterfaceEvent(actor, value, safeSystemUsageReference(value.reference)) : undefined,
      eventId: value.eventId, actor: actorMetadata(actor), kind: value.kind, source: "client", path: safeSystemUsagePath(value.path),
      title: safeSystemUsageText(value.title), reference: safeSystemUsageReference(value.reference), rpcPath: null, outcome: null, at: timestamp,
    }));
    try { return { enabled: true, accepted: await insert(await database(), batch) }; }
    catch { signal("system_usage_write_failed"); return { enabled: true, accepted: 0 }; }
  }
  async function summary(actor: SystemUsageActor, raw: SystemUsageSummaryInput): Promise<SystemUsageSummary> {
    const input = systemUsageSummaryInput.parse(raw);
    const db = await currentViewer(actor);
    const base = { enabled: enabled(), day: input.day, generatedAt: new Date(now()).toISOString(), rows: [], total: 0, page: input.page, pageSize: input.pageSize };
    if (!base.enabled) return base;
    const { startMs, endMs } = systemUsageDayWindow(input.day);
    const search = input.search?.trim() ?? "";
    const where = search ? sql`(INSTR(LOWER(COALESCE(u.name,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(u.username,'')),LOWER(${search}))>0)` : sql`1=1`;
    try {
      const [count] = await rows(db, sql`SELECT COUNT(*) AS total FROM users u WHERE ${where}`);
      const people = await rows(db, sql`SELECT u.id,u.name,u.username,u.role,u.isActive FROM users u WHERE ${where} ORDER BY u.name,u.username,u.id LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
      if (!people.length) return { ...base, total: Number(count?.total ?? 0) };
      const ids = people.map(person => sql`${Number(person.id)}`);
      const time = sql`occurredAt>=${utcSql(startMs)} AND occurredAt<${utcSql(endMs)}`;
      const aggregates = await rows(db, sql`SELECT userId,
        CAST(MIN(CASE WHEN kind='login' THEN occurredAt END) AS CHAR) AS firstLoginAt,
        CAST(MIN(CASE WHEN kind<>'login' THEN occurredAt END) AS CHAR) AS firstActivityAt,
        CAST(MAX(CASE WHEN kind<>'login' THEN occurredAt END) AS CHAR) AS lastActivityAt
        FROM system_usage_events WHERE userId IN (${sql.join(ids, sql`,`)}) AND ${time} GROUP BY userId`);
      const latest = await rows(db, sql`SELECT ${eventColumns} FROM
        (SELECT *,ROW_NUMBER() OVER(PARTITION BY userId ORDER BY occurredAt DESC,id DESC) AS usageRank FROM system_usage_events
          WHERE userId IN (${sql.join(ids, sql`,`)}) AND ${time} AND kind<>'login') e WHERE e.usageRank=1`);
      const totals = new Map(aggregates.map(row => [Number(row.userId), row]));
      const last = new Map(latest.map(row => [Number(row.userId), event(row)]));
      return { ...base, total: Number(count?.total ?? 0), rows: people.map(person => {
        const values = totals.get(Number(person.id));
        return { userId: Number(person.id), name: person.name ?? null, username: person.username ?? null, role: person.role, isActive: Number(person.isActive),
          firstLoginAt: iso(values?.firstLoginAt), firstActivityAt: iso(values?.firstActivityAt), lastActivityAt: iso(values?.lastActivityAt), lastEvent: last.get(Number(person.id)) ?? null };
      }) };
    } catch { throw unavailable(); }
  }
  // currentViewer has authorized the request. Read only the current page of
  // client interactions, never an unbounded or per-row scan of the stamp table.
  async function linkInteractions(db: SystemUsageDatabase, page: any[]) {
    const details = new Map<string, { auditAction: string; searchText?: string }>();
    if (!interfaceAuditEnabled()) return details;
    const selected = page.filter(e => e.kind === "interaction" && e.source === "client" &&
      Number.isSafeInteger(Number(e.userId)) && uiEventId.test(e.eventId) && iso(e.occurredAt));
    if (!selected.length) return details;
    const key = (id: number, uuid: string) => id + "/" + uuid;
    const requested = new Map(selected.map(row => [key(row.userId, row.eventId), row]));
    const times = selected.map(e => Date.parse(iso(e.occurredAt)!));
    const ids = Array.from(new Set(selected.map(e => Number(e.userId))));
    const cutoff = utcSql(now() - searchVisibilityDays * 86400000);
    const terms = searchAuditEnabled();
    const term = terms ? sql`CASE WHEN receivedAt >= ${cutoff} AND actionCode LIKE 'ui.%.search'
      THEN searchText ELSE NULL END` : sql`NULL`;
    const linked = await rows(db, sql`SELECT userId, sessionTraceId, actionCode, ${term} AS matchedText
      FROM timestamp_audit_events
      WHERE userId IN (${sql.join(ids.map(uid => sql`${uid}`), sql`,`)})
      AND receivedAt BETWEEN ${utcSql(Math.min(...times) - 1000)} AND ${utcSql(Math.max(...times) + 60000)}
      AND sessionTraceId IN (${sql.join(selected.map(e => sql`${e.eventId}`), sql`,`)})
      AND category='activity' AND moduleCode='ui' AND outcome='success'`);
    const seen = new Set<string>();
    for (const item of linked) {
      const k = key(item.userId, item.sessionTraceId);
      const row = requested.get(k);
      if (!row) continue;
      if (seen.has(k)) { details.delete(k); continue; }
      seen.add(k);
      const code = interfacePage(row.path || "")?.code;
      if (!code || !item.actionCode?.startsWith("ui." + code + ".")) continue;
      const auditAction = item.actionCode.slice(code.length + 4);
      const searchText = terms && auditAction === "search" ? approvedSearchText(item.matchedText) : undefined;
      details.set(k, { auditAction, ...(searchText ? { searchText } : {}) });
    }
    return details;
  }
  async function timeline(actor: SystemUsageActor, raw: SystemUsageTimelineInput): Promise<SystemUsageTimeline> {
    const input = systemUsageTimelineInput.parse(raw);
    const db = await currentViewer(actor);
    const base = { enabled: enabled(), day: input.day, generatedAt: new Date(now()).toISOString(), rows: [], total: 0, page: input.page, pageSize: input.pageSize };
    if (!base.enabled) return base;
    const { startMs, endMs } = systemUsageDayWindow(input.day);
    const conditions: SQL[] = [sql`e.occurredAt>=${utcSql(startMs)}`, sql`e.occurredAt<${utcSql(endMs)}`];
    if (input.userId != null) conditions.push(sql`e.userId=${input.userId}`);
    const search = input.search?.trim();
    if (search) conditions.push(sql`(INSTR(LOWER(COALESCE(e.path,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(e.title,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(e.reference,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(e.rpcPath,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(u.name,'')),LOWER(${search}))>0 OR INSTR(LOWER(COALESCE(u.username,'')),LOWER(${search}))>0)`);
    const where = sql.join(conditions, sql` AND `);
    try {
      const [count] = await rows(db, sql`SELECT COUNT(*) AS total FROM system_usage_events e INNER JOIN users u ON u.id=e.userId WHERE ${where}`);
      const events = await rows(db, sql`SELECT ${eventColumns},e.eventId,u.name,u.username,e.roleSnapshot AS role FROM system_usage_events e INNER JOIN users u ON u.id=e.userId WHERE ${where} ORDER BY e.occurredAt DESC,e.id DESC LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`);
      const links = await linkInteractions(db, events).catch(() => {
        signal("system_usage_timestamps_unavailable");
        return new Map<string, never>();
      });
      return { ...base, total: Number(count?.total ?? 0), rows: events.map(row => ({ ...event(row),
        ...links.get(row.userId + "/" + row.eventId), userId: Number(row.userId), name: row.name ?? null, username: row.username ?? null, role: row.role })) };
    } catch { throw unavailable(); }
  }
  return { record, summary, timeline, recordLogin, recordOperation, flush };
}
const service = createSystemUsageService({
  getDb: async () => (await import("../../_core/db/client")).getDb(),
  onError: reason => console.warn("[System usage]", reason),
});
export const recordSystemUsageLogin = service.recordLogin;
export const recordSystemUsageOperation = service.recordOperation;
export const recordSystemUsageEvents = service.record;
export const readSystemUsageSummary = service.summary;
export const readSystemUsageTimeline = service.timeline;
