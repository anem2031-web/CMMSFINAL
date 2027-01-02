import {
  uiHeader,
  uiBatchLimit,
  uiEventId,
  type InterfaceTrace,
} from "../../../shared/interface-timestamps";
import type { AppRole } from "../../../shared/roles";
import type {
  SystemUsageActor,
  SystemUsageRecordInput,
} from "../../../shared/system-usage";
import { interfacePage } from "./pages";
import { createTimestampAudit } from "./service";
import { createAuditWriter } from "./writer";
import { allowedSearchField, approvedSearchText } from "../../../shared/audit-search";
import { appendEvent } from "./store";
import { recoveryOptions } from "./recovery";

export const timestampWriter = createAuditWriter(
  async () => (await import("../../_core/db/client")).getDb(),
  undefined,
  recoveryOptions(process.env, interfaceAuditEnabled)
);

export function interfaceAuditEnabled() {
  return (
    process.env.TIMESTAMP_AUDIT_ENABLED === "true" &&
    process.env.TIMESTAMP_AUDIT_UI_ENABLED === "true" &&
    process.env.SYSTEM_USAGE_TRACKING_ENABLED === "true"
  );
}

export function searchAuditEnabled() {
  return interfaceAuditEnabled() && process.env.VITE_TIMESTAMP_AUDIT_SEARCH_ENABLED === "true";
}

// A hint for matching the originating gesture. Never use for access, identity,
// successful completion or retry decisions. Index is the actual tRPC batch slot.
export function originatingEvent(
  headers: Record<string, string | string[] | undefined> | undefined,
  index: number
) {
  if (
    !interfaceAuditEnabled() ||
    !headers ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= uiBatchLimit
  )
    return;
  const value = headers[uiHeader];
  if (typeof value !== "string" || value.length > uiBatchLimit * 37) return;
  const keys = value.split(",");
  if (
    keys.length > uiBatchLimit ||
    keys.some(key => key !== "-" && !uiEventId.test(key))
  )
    return;
  const key = keys[index];
  return key && key !== "-" ? key : undefined;
}

type Target = NonNullable<InterfaceTrace["target"]>;
const targets: Record<Target, readonly string[]> = {
  catalog_item: ["Inventory"],
  inventory: ["Inventory"],
  ticket: ["Tickets"],
  operational_issue: [
    "OperationalIssues",
    "WarehouseRequestsPage",
    "ReturnsCenter",
  ],
  document: ["DocumentsCenter"],
  work_item: ["YourWork"],
};
type Input = SystemUsageRecordInput["events"][number];
function compatible(kind: Input["kind"], action: InterfaceTrace["action"]) {
  return kind === "interaction"
    ? action !== "page" && action !== "dialog"
    : kind === action;
}

// A client reference is a hint only. Keep the interaction even if the hint
// does not belong to its target family or contradicts the order ID.
function interfaceReference(
  meta: InterfaceTrace,
  kind: Input["kind"],
  reference: string | null
) {
  if (!reference || (!meta.target && kind !== "dialog")) return;
  if (meta.target === "ticket" && !/^MT-(?:\d{4}-\d+|\d{2}-\d{3,10})(?:-\d+)?$/.test(reference))
    return;
  if (meta.target === "operational_issue") {
    if (/^OPR-\d{2}-\d{3,10}$/.test(reference)) return meta.targetId ? reference : undefined;
    const match = /^OPR-\d{4}-(\d+)$/.exec(reference);
    if (
      !match ||
      (meta.targetId !== undefined && Number(match[1]) !== meta.targetId)
    )
      return;
  }
  return reference;
}

// Prepare timing before the legacy async write. Only the already-authorized,
// accepted batch may enqueue these entries. Never retain an event body.
export function beginInterfaceEvent(
  actor: SystemUsageActor,
  input: Input,
  reference: string | null
) {
  const meta = input.trace;
  if (!meta || !interfaceAuditEnabled()) return;
  try {
    if (!uiEventId.test(input.eventId) || !compatible(input.kind, meta.action))
      return;
    const page = interfacePage(input.path);
    if (!page || (meta.target && !targets[meta.target].includes(page.code)))
      return;
    const action = "ui." + page.code + "." + meta.action;
    const tabCode = meta.tab?.replaceAll("-", "_");
    const entityType = meta.target ?? page.code;
    const entityId = meta.target ? meta.targetId : page.id;
    const id = input.eventId;
    const audit = createTimestampAudit({
      enabled: true,
      policies: {
        [action]: {
          category: "activity",
          entityType,
          tabs: tabCode ? [tabCode] : [],
        },
      },
    });
    const attempt = audit.begin(action, {
      actor: { kind: "user", id: actor.id, role: actor.role as AppRole },
      eventMs: meta.eventMs,
      sessionTraceId: id,
      tabCode,
    });
    const referenceNumber = interfaceReference(meta, input.kind, reference);
    const term = meta.action === "search" && !meta.target && meta.search &&
      searchAuditEnabled() && allowedSearchField(input.path, meta.search.field)
      ? approvedSearchText(meta.search.text) : undefined;
    return () => {
      try {
        // Success means receipt of UI metadata only, never success of a business command.
        const entry = attempt.finish({
          outcome: "success",
          entityId,
          referenceNumber,
        });
        if (entry.state !== "ready") return timestampWriter.warn("invalid");
        if (term) {
          const event = entry.event;
          timestampWriter.enqueue({
            event,
            appendTo: db => appendEvent(db, event, term),
          }, "interface");
        } else timestampWriter.enqueue(entry, "interface");
      } catch {
        timestampWriter.warn("invalid");
      }
    };
  } catch {
    timestampWriter.warn("invalid");
    return;
  }
}
