import { sql, type SQL } from "drizzle-orm";
import type { AuditEvent } from "./service";
import { field } from "./fields";

// Inject a transaction or an explicit executor. Never open a connection or retry here.
export type AuditExecutor = { execute(statement: SQL): Promise<unknown> };

export type AppendResult =
  | "inserted"
  | "duplicate"
  | "unavailable"
  | "retryable"
  | "unverified";

const transientCodes = new Set<unknown>([
  "ER_LOCK_DEADLOCK",
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_CON_COUNT_ERROR",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
]);

// Inspect only driver codes (including Drizzle's cause), never SQL, messages or values.
export function classifyAppendError(
  error: unknown
): "duplicate" | "retryable" | "unavailable" {
  try {
    let transient = false;
    for (const source of [error, field(error, "cause")]) {
      const code = field(source, "code");
      const errno = field(source, "errno");
      if (code === "ER_DUP_ENTRY" || errno === 1062) return "duplicate";
      if (
        transientCodes.has(code) ||
        errno === 1213 ||
        errno === 1205 ||
        errno === 1040
      )
        transient = true;
    }
    return transient ? "retryable" : "unavailable";
  } catch {
    return "unavailable";
  }
}

// Annual sequences are independent of entity IDs. Validate these associations
// inside the existing insert, including retries, without relying on a numeric suffix.
function storedReference(e: AuditEvent) {
  const ref = e.referenceNumber;
  if (e.entityType === "operational_issue" && ref && /^OPR-\d{2}-\d+$/.test(ref))
    return sql`(SELECT orderNumber FROM operational_issue_orders WHERE id=${e.entityId} AND orderNumber=${ref})`;
  if (e.entityType === "external_maintenance_job" && ref && /^EXT-(OUT|HND|RET)-\d{2}-\d+$/.test(ref)) {
    const field = sql.identifier(ref.startsWith("EXT-OUT-") ? "exitDocumentNumber" :
      ref.startsWith("EXT-RET-") ? "returnDocumentNumber" : "handoverDocumentNumber");
    return sql`(SELECT ${field} FROM external_maintenance_jobs WHERE id=${e.entityId} AND ${field}=${ref})`;
  }
  return ref;
}

/** An insert in a transaction becomes durable only after its caller commits. */
export async function appendEvent(
  db: AuditExecutor,
  e: AuditEvent,
  searchText?: string
): Promise<AppendResult> {
  try {
    // Optional side value. Never put search terms in journal files or snapshots.
    const includeSearch = searchText !== undefined && e.module === "ui" &&
      e.category === "activity" && e.action.endsWith(".search") &&
      process.env.VITE_TIMESTAMP_AUDIT_SEARCH_ENABLED === "true";
    const result = await db.execute(sql`INSERT INTO timestamp_audit_events
      (eventId, correlationId, sessionTraceId, actorKind, userId, roleSnapshot,
       category, moduleCode, actionCode, tabCode, entityType, entityId, referenceNumber,
       outcome, reasonCode, beforeJson, afterJson,
       eventAt, receivedAt, completedAt, durationMs, clockReversed${includeSearch ? sql`, searchText` : sql``})
      VALUES
      (${e.eventId}, ${e.correlationId}, ${e.sessionTraceId}, ${e.actorKind}, ${e.userId}, ${e.roleSnapshot},
       ${e.category}, ${e.module}, ${e.action}, ${e.tabCode}, ${e.entityType}, ${e.entityId}, ${storedReference(e)},
       ${e.outcome}, ${e.reasonCode}, ${e.beforeJson}, ${e.afterJson},
       ${e.eventAt}, ${e.receivedAt}, ${e.completedAt}, ${e.durationMs}, ${Number(e.clockReversed)}${includeSearch ? sql`, ${searchText}` : sql``})`);
    // mysql2 returns [ResultSetHeader, fields] for this single INSERT.
    const header =
      Array.isArray(result) && result.length === 2
        ? field(result, "0")
        : undefined;
    return !Array.isArray(header) &&
      field(header, "affectedRows") === 1 &&
      field(header, "warningStatus") === 0
      ? "inserted"
      : "unverified";
  } catch (err) {
    // A server using an older schema must still be able to record the search action.
    if (searchText !== undefined && [err, field(err, "cause")].some(cause =>
      field(cause, "errno") === 1054 || field(cause, "code") === "ER_BAD_FIELD_ERROR"
    )) return appendEvent(db, e);
    return classifyAppendError(err);
  }
}
