import { field, id, revision as count } from "./fields";

// Local constants only. Importing PMV2 services here would load their database.
const roles = [
  "team",
  "technician",
  "warehouse",
  "maintenance_manager",
  "purchase_manager",
  "purchase_requester",
  "delegate",
  "accountant",
  "senior_management",
  "ticket_team",
];
const roleCode = (role: string) =>
  "SLA-" + role.replaceAll("_", "-").toUpperCase();
const roleCodes = roles.map(roleCode);

function day(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const time = Date.parse(value + "T00:00:00Z");
  if (
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value
  )
    return value;
}

// The manual sweep returns UTC ISO time from the service, not a task ID.
// Keep the full instant in a bounded reference, separate from the event ID.
function sweepReference(value: unknown) {
  if (typeof value !== "string") return;
  const parts =
    /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\.(\d{3})Z$/.exec(
      value
    );
  if (!parts || !day(parts[1])) return;
  return "PM-ALERT-" + parts[1] + "-" + parts.slice(2).join("") + "Z";
}

// These operations have no returned row identifier. The final writer also
// verifies the exact action, entity and key; no generic reference fallback.
export function pmv2KeyedTarget(
  action: string,
  entity: string,
  reference?: string
) {
  if (action === "pmv2.monitoring.updateSlaRule")
    return (
      entity === "pmv2_sla_rule" && !!reference && roleCodes.includes(reference)
    );
  if (action === "pmv2.monitoring.runAlertSweep") {
    const parts =
      /^PM-ALERT-(\d{4}-\d{2}-\d{2})-([01]\d|2[0-3])[0-5]\d[0-5]\d\d{3}Z$/.exec(
        reference ?? ""
      );
    return entity === "pmv2_alert_sweep" && !!parts && !!day(parts[1]);
  }
  const review =
    action === "pmv2.reports.clearReview" && entity === "pmv2_daily_review";
  const scheduler =
    action === "pmv2.scheduler.runForDate" && entity === "pmv2_scheduler_run";
  if (!review && !scheduler) return false;
  const parts = /^PM-(REVIEW|RUN)-(\d{4}-\d{2}-\d{2})-(ALL|[1-9]\d*)$/.exec(
    reference ?? ""
  );
  if (!parts || parts[1] !== (review ? "REVIEW" : "RUN") || !day(parts[2]))
    return false;
  return parts[3] === "ALL" ? scheduler : !!id(Number(parts[3]));
}

export const pmv2Statuses = [
  "enabled",
  "disabled",
  "alerts_checked",
  "draft_created",
  "plan_updated",
  "item_added",
  "item_updated",
  "specialty_created",
  "checklist_created",
  "checklist_item_created",
  "team_created",
  "program_created",
  "update_accepted",
  "no_update_fields",
  "site_target_added",
  "section_target_added",
  "asset_target_added",
  "member_added",
  "member_reactivated",
  "member_deactivated",
  "reviewed",
  "clear_requested",
  "generated",
  "existing_only",
  "no_due_work",
  "active",
  "paused",
  "resumed",
  "deleted",
  "retired",
  "item_disabled",
  "visit_created",
  "visit_joined",
  "visit_continued",
  "visit_ended",
  "ok",
  "fixed",
  "needs_material",
  "needs_ticket",
  "team_inventory",
  "material_requested",
  "material_received",
];
type Status = (typeof pmv2Statuses)[number];
type Meta = {
  date?: string;
  teamId?: number;
  programId?: number;
  planId?: number;
  checklistId?: number;
  hasPatch?: boolean;
  targetType?: "site" | "section" | "asset";
  role?: string;
  active?: boolean;
  sla?: number | null;
  reminder?: number | null;
  taskId?: number;
  itemId?: number;
};
function minutes(value: unknown) {
  if (value === null) return null;
  const n = id(value);
  return n !== undefined && n <= 129600 ? n : undefined;
}
// Only the presence of an editable field matters. The observer never keeps
// names, descriptions, schedule JSON or a proposed manager's identity.
const updateFields = new Map<string, readonly string[]>([
  [
    "pmv2.programs.update",
    ["title", "teamId", "checklistId", "estimatedDurationMinutes", "isActive"],
  ],
  [
    "pmv2.organization.teams.update",
    ["specialtyId", "code", "warehouseId", "deviceUserId", "isActive"],
  ],
  [
    "pmv2.organization.specialties.update",
    [
      "code",
      "name",
      "nameEn",
      "nameUr",
      "description",
      "managerUserId",
      "isActive",
    ],
  ],
  ["pmv2.checklists.update", ["name", "description", "isActive"]],
  [
    "pmv2.checklists.items.update",
    [
      "title",
      "sortOrder",
      "isRequired",
      "isActive",
      "frequency",
      "frequencyValue",
      "weekday",
      "monthDay",
      "anchorDate",
      "scheduleConfigJson",
    ],
  ],
]);

export function pmv2Input(path: string, input: unknown): Meta {
  const read = (key: string) => field(input, key);
  if (path === "pmv2.monitoring.updateSlaRule") {
    const role = read("roleKey"),
      active = read("isActive");
    if (
      typeof role !== "string" ||
      !roles.includes(role) ||
      typeof active !== "boolean"
    )
      return {};
    return {
      role,
      active,
      sla: minutes(read("slaMinutes")),
      reminder: minutes(read("reminderMinutes")),
    };
  }
  if (path === "pmv2.scheduler.runForDate") {
    const program = read("programId");
    if (program !== undefined && !id(program)) return {};
    return { date: day(read("date")), programId: id(program) };
  }
  if (path.startsWith("pmv2.reports."))
    return { date: day(read("date")), teamId: id(read("teamId")) };
  if (
    path === "pmv2.simplified.addItem" ||
    path === "pmv2.simplified.updatePlan" ||
    path === "pmv2.simplified.updateItem"
  )
    return { planId: id(read("planId")), itemId: id(read("itemId")) };
  if (path === "pmv2.programs.targets.add") {
    const type = read("type");
    if (
      (type !== "site" && type !== "section" && type !== "asset") ||
      !id(read(type + "Id"))
    )
      return {};
    return { programId: id(read("programId")), targetType: type };
  }
  // For updates the service reads the parent from storage. Any extra raw
  // checklistId on an update is untrusted and must not become a reference.
  if (path === "pmv2.checklists.items.create")
    return { checklistId: id(read("checklistId")) };
  const fields = updateFields.get(path);
  if (fields) return { hasPatch: fields.some(key => read(key) !== undefined) };
  if (path === "pmv2.simplified.disableItem")
    return { itemId: id(read("itemId")) };
  if (path.startsWith("pmv2.technician."))
    return { taskId: id(read("taskId")) };
  return {};
}

type Snapshot = {
  status: Status;
  quantity?: number;
  recipientId?: number;
  visitId?: number;
  checkedTasks?: number;
  delivered?: number;
  programId?: number;
  planId?: number;
  checklistId?: number;
  createdTasks?: number;
  existingTasks?: number;
  createdTaskItems?: number;
  pendingReturnQuantity?: number;
};
function success(
  entityId: number | undefined,
  after: Snapshot,
  referenceNumber?: string
) {
  return { outcome: "success" as const, entityId, after, referenceNumber };
}
function pending(
  entityId?: number,
  reasonCode = "INCOMPLETE",
  referenceNumber?: string
) {
  return {
    outcome: "not_completed" as const,
    entityId,
    reasonCode,
    referenceNumber,
  };
}

function scheduler(meta: Meta, data: unknown) {
  if (!meta.date || field(data, "date") !== meta.date) return pending();
  const reference = "PM-RUN-" + meta.date + "-" + (meta.programId ?? "ALL");
  const createdTasks = count(field(data, "createdTasks")),
    existingTasks = count(field(data, "existingTasks")),
    createdTaskItems = count(field(data, "createdTaskItems"));
  const errors = field(data, "errors");
  if (
    createdTasks === undefined ||
    existingTasks === undefined ||
    createdTaskItems === undefined ||
    !Array.isArray(errors)
  )
    return pending(undefined, "INCOMPLETE", reference);
  if (errors.length)
    return pending(
      undefined,
      createdTasks || existingTasks || createdTaskItems
        ? "PARTIAL"
        : "INCOMPLETE",
      reference
    );
  const status =
    createdTasks || createdTaskItems
      ? "generated"
      : existingTasks
        ? "existing_only"
        : "no_due_work";
  return success(
    undefined,
    { status, createdTasks, existingTasks, createdTaskItems },
    reference
  );
}

function sla(meta: Meta, data: unknown) {
  if (
    !meta.role ||
    meta.sla === undefined ||
    meta.reminder === undefined ||
    !Array.isArray(data) ||
    data.length > roles.length
  )
    return pending();
  const reference = roleCode(meta.role);
  let match: unknown;
  for (let i = 0; i < data.length; i++) {
    const row = field(data, String(i));
    if (field(row, "roleKey") !== meta.role) continue;
    if (match) return pending(undefined, "INCOMPLETE", reference);
    match = row;
  }
  if (
    field(match, "configured") !== true ||
    field(match, "isActive") !== meta.active ||
    field(match, "slaMinutes") !== meta.sla ||
    field(match, "reminderMinutes") !== meta.reminder
  )
    return pending(undefined, "INCOMPLETE", reference);
  return success(
    undefined,
    { status: meta.active ? "enabled" : "disabled" },
    reference
  );
}

function issueResult(
  target: number,
  issue: unknown,
  actorId: number,
  received?: boolean
) {
  const relink = field(issue, "requiresRelink") === true;
  if (relink) {
    const ref = field(issue, "pendingDeliveryNumber");
    return pending(
      target,
      "RELINK_REQUIRED",
      typeof ref === "string" &&
        ref.length <= 120 &&
        /^DLV-(?:\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)*|\d{2}-\d{3,10})$/.test(ref)
        ? ref
        : undefined
    );
  }
  if (field(issue, "partial") === true) return pending(target, "PARTIAL");
  const posted = field(issue, "posted"),
    qty = field(issue, "issuedQuantity");
  const recipient = id(field(issue, "recipientUserId"));
  if (
    received === false ||
    field(issue, "completed") !== true ||
    field(issue, "partial") !== false ||
    !Array.isArray(posted) ||
    !posted.length ||
    typeof qty !== "number" ||
    !Number.isFinite(qty) ||
    qty <= 0 ||
    recipient !== actorId
  )
    return pending(target);
  return success(target, {
    status: "material_received",
    quantity: qty,
    recipientId: recipient,
  });
}
function technician(
  path: string,
  target: number,
  data: unknown,
  meta: Meta,
  actorId: number
) {
  const read = (key: string) => field(data, key);
  if (path === "pmv2.technician.receiveReadyMaterial")
    return issueResult(target, data, actorId);
  if (!meta.taskId || read("taskId") !== meta.taskId) return pending();
  if (path === "pmv2.technician.endVisit") {
    if (!read("endedAt")) return pending(target);
    return success(target, { status: "visit_ended" });
  }
  if (read("taskItemId") !== target) return pending();
  const visitId = id(read("visitId"));
  switch (path) {
    case "pmv2.technician.startItem":
    case "pmv2.technician.resumeItem": {
      const created = read("visitCreated"),
        joined = read("joinedVisit");
      if (
        !visitId ||
        read("itemStatus") !== "in_progress" ||
        typeof created !== "boolean" ||
        typeof joined !== "boolean"
      )
        return pending(target);
      return success(target, {
        status: created
          ? "visit_created"
          : joined
            ? "visit_joined"
            : "visit_continued",
        visitId,
      });
    }
    case "pmv2.technician.submitBasicResult": {
      const status = read("result"),
        pendingReturnQuantity = read("pendingReturnQuantity");
      if (
        !visitId ||
        read("itemStatus") !== "completed" ||
        (status !== "ok" && status !== "fixed") ||
        typeof pendingReturnQuantity !== "number" ||
        !Number.isFinite(pendingReturnQuantity) ||
        pendingReturnQuantity < 0
      )
        return pending(target);
      return success(target, { status, visitId, pendingReturnQuantity });
    }
    case "pmv2.technician.submitDependencyResult": {
      const status = read("result");
      if (
        !visitId ||
        !(
          (status === "needs_ticket" &&
            read("itemStatus") === "waiting_ticket") ||
          (status === "needs_material" &&
            read("itemStatus") === "waiting_material")
        )
      )
        return pending(target);
      return success(target, { status, visitId });
    }
    case "pmv2.technician.submitAndReceiveMaterialNeed":
    case "pmv2.technician.submitMaterialNeed": {
      if (!id(read("routeDecisionActionId"))) return pending(target);
      const combined = path === "pmv2.technician.submitAndReceiveMaterialNeed";
      if (read("route") === "material_request") {
        if (
          read("materialRequestCreated") !== true ||
          !id(read("requestId")) ||
          !id(read("materialRequestItemId")) ||
          (combined &&
            (read("receivedFromTeamWarehouse") !== false ||
              read("issue") !== null))
        )
          return pending(target);
        return success(target, { status: "material_requested" });
      }
      if (
        read("route") !== "team_inventory" ||
        read("materialRequestCreated") !== false
      )
        return pending(target);
      if (!combined) return success(target, { status: "team_inventory" });
      return issueResult(
        target,
        read("issue"),
        actorId,
        read("receivedFromTeamWarehouse") === true
      );
    }
  }
}

// Only the explicitly registered procedures use this result contract.
export function pmv2Details(
  path: string,
  target: number | undefined,
  meta: Meta,
  data: unknown,
  actorId: number
) {
  const read = (key: string) => field(data, key);
  if (path === "pmv2.monitoring.runAlertSweep") {
    const reference = sweepReference(read("generatedAt"));
    const checkedTasks = count(read("checkedTasks"));
    const delivered = count(read("delivered"));
    // One task can produce multiple notifications for multiple recipients.
    if (
      !reference ||
      checkedTasks === undefined ||
      delivered === undefined ||
      (!checkedTasks && delivered)
    )
      return pending(undefined, "INCOMPLETE", reference);
    return success(
      undefined,
      { status: "alerts_checked", checkedTasks, delivered },
      reference
    );
  }
  if (path === "pmv2.monitoring.updateSlaRule") return sla(meta, data);
  if (path === "pmv2.scheduler.runForDate") return scheduler(meta, data);
  if (path.startsWith("pmv2.reports.")) {
    if (!meta.date || !meta.teamId) return pending();
    const reference = "PM-REVIEW-" + meta.date + "-" + meta.teamId;
    if (path === "pmv2.reports.clearReview")
      return read("ok") === true
        ? success(undefined, { status: "clear_requested" }, reference)
        : pending(undefined, "INCOMPLETE", reference);
    if (
      !target ||
      read("reportDate") !== meta.date ||
      read("teamId") !== meta.teamId ||
      read("reviewedById") !== actorId
    )
      return pending(undefined, "INCOMPLETE", reference);
    return success(target, { status: "reviewed" }, reference);
  }
  switch (path) {
    case "pmv2.simplified.create":
      return target ? success(target, { status: "draft_created" }) : pending();
    case "pmv2.simplified.updatePlan":
      return target && target === meta.planId
        ? success(target, { status: "plan_updated" })
        : pending();
    case "pmv2.simplified.addItem":
    case "pmv2.simplified.updateItem": {
      const update = path === "pmv2.simplified.updateItem";
      if (!target || !meta.planId || (update && target !== meta.itemId))
        return pending();
      return success(target, {
        status: update ? "item_updated" : "item_added",
        planId: meta.planId,
      });
    }
    case "pmv2.organization.specialties.create":
      return target
        ? success(target, { status: "specialty_created" })
        : pending();
    case "pmv2.checklists.create":
      return target
        ? success(target, { status: "checklist_created" })
        : pending();
    case "pmv2.checklists.items.create":
      if (!target || !meta.checklistId) return pending();
      return success(target, {
        status: "checklist_item_created",
        checklistId: meta.checklistId,
      });
    case "pmv2.organization.teams.create":
      return target ? success(target, { status: "team_created" }) : pending();
    case "pmv2.programs.create":
      return target
        ? success(target, { status: "program_created" })
        : pending();
    case "pmv2.organization.specialties.update":
    case "pmv2.checklists.update":
    case "pmv2.checklists.items.update":
    case "pmv2.organization.teams.update":
    case "pmv2.programs.update":
      if (!target || read("success") !== true || meta.hasPatch === undefined)
        return pending(target);
      return success(target, {
        status: meta.hasPatch ? "update_accepted" : "no_update_fields",
      });
    case "pmv2.programs.targets.add":
      if (!target || !meta.programId || !meta.targetType) return pending();
      return success(target, {
        status: meta.targetType + "_target_added",
        programId: meta.programId,
      });
  }
  if (!target) return;
  if (path.startsWith("pmv2.technician."))
    return technician(path, target, data, meta, actorId);
  switch (path) {
    case "pmv2.organization.teams.members.add": {
      const reactivated = read("reactivated");
      if (typeof reactivated !== "boolean") return pending(target);
      return success(target, {
        status: reactivated ? "member_reactivated" : "member_added",
      });
    }
    case "pmv2.organization.teams.members.deactivate":
      return read("success") === true
        ? success(target, { status: "member_deactivated" })
        : pending(target);
    case "pmv2.simplified.activate":
    case "pmv2.simplified.pause":
      // Both handlers complete with void. No visit count is implied.
      return data === undefined
        ? success(target, {
            status: path === "pmv2.simplified.activate" ? "active" : "paused",
          })
        : pending(target);
    case "pmv2.simplified.resume": {
      const occurrences = read("occurrences");
      return Array.isArray(occurrences)
        ? success(target, { status: "resumed", quantity: occurrences.length })
        : pending(target);
    }
    case "pmv2.simplified.deletePlan": {
      const kind = read("kind"),
        quantity = count(read("cancelledFutureTasks"));
      if ((kind !== "deleted" && kind !== "retired") || quantity === undefined)
        return pending(target);
      return success(target, { status: kind, quantity });
    }
    case "pmv2.simplified.disableItem":
      return meta.itemId === target
        ? success(target, { status: "item_disabled" })
        : pending();
  }
}
