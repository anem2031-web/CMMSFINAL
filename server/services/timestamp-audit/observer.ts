import { deletedOrderNumber } from "./purchase-deletion";
import { createHash } from "node:crypto";
import { documentAction, documentDetails } from "./document-evidence";
import { backupAction, backupPolicies, backupDetails } from "./backups";
import { pushAction, pushPolicies, pushDetails } from "./push-subscriptions";
import {
  catalogTokenAction,
  catalogTokenDetails,
  catalogTokenPolicies,
} from "./catalog-tokens";
import {
  authenticationAction,
  authenticationDetails,
  authenticationPolicies,
} from "./authentication";
import {
  accountAction,
  accountDetails,
  accountPolicies,
} from "./account-changes";
import { pscmRule, pscmDetails } from "./pscm";
import {
  preparationRule,
  preparationInput,
  preparationDetails,
} from "./supply-preparation";
import {
  overrideRule,
  overrideInput,
  overrideDetails,
} from "./manual-translation";
import { assetRule, assetInput, assetDetails } from "./assets";
import {
  improvementRule,
  improvementInput,
  improvementDetails,
} from "./improvement";
import {
  organizationRule,
  organizationInput,
  organizationDetails,
} from "./organization";
import { catalogRule, catalogInput, catalogDetails } from "./catalog";
import { field, id, revision } from "./fields";
import { pmv2Details, pmv2Input, pmv2Statuses } from "./pmv2";
import { EXTERNAL_MAINTENANCE_STATUS as external } from "../../../shared/externalMaintenanceWorkflow";
import type { Stage } from "../../../shared/maintenance-team-tickets/model";
import {
  MAINTENANCE_INSPECTION_WORKFLOW_STATUS as inspection,
  type AppRole,
} from "../../../shared/roles";
import { bindings, type Binding } from "./bindings";
import {
  auditReference,
  createTimestampAudit,
  type AuditPolicies,
} from "./service";
import type { AuditClock } from "./clock";
import type { createAuditWriter } from "./writer";

type Actor = { id: number; role: AppRole; isActive: number };
type RpcResult =
  | { ok: true; data: unknown }
  | { ok: false; error?: { code: string } };
type Writer = ReturnType<typeof createAuditWriter>;
const teamStages = {
  action_required: true,
  waiting_material: true,
  ready_to_repair: true,
  awaiting_review: true,
  blocked: true,
  external_requested: true,
  external_in_progress: true,
  reinstall_required: true,
  closed: true,
} satisfies Record<Stage, true>;
const assignmentStates = [...Object.keys(teamStages), "created", "existing"];
// Only transitions guaranteed by a successful procedure. Ambiguous actions
// (including promotion to an existing child) keep the action code alone.
const ticketTransitions = {
  "tickets.submitForTriage": "pending_triage",
  "tickets.approve": "approved",
  "tickets.approveWork": "work_approved",
  "tickets.approveWorkForItem": "work_approved",
  "tickets.startRepair": "in_progress",
  "tickets.startRepairForItem": "in_progress",
  "tickets.startItExecution": "in_progress",
  "tickets.requestPurchase": "needs_purchase",
  "tickets.completeRepair": "repaired",
  "tickets.markRepaired": "repaired",
  "tickets.markVerified": "verified",
  "tickets.completeRepairForItem": "ready_for_closure",
  "tickets.completeWithParts": "ready_for_closure",
  "tickets.markReadyForClosure": "ready_for_closure",
  "tickets.closeTicketItem": "closed",
  "tickets.close": "closed",
  "tickets.closeBySupervisor": "closed",
  "tickets.finalClose": "closed",
  "tickets.closeParentTicket": "closed",
  "tickets.confirmCompletion": "requester_confirmed",
  "tickets.returnItPurchaseNeed": "returned",
} as const;
const ticketStatuses = [
  ...Array.from(new Set(Object.values(ticketTransitions))),
  inspection.APPROVED,
  inspection.RETURNED_FOR_CORRECTION,
  inspection.SUBMITTED_FOR_REVIEW,
  "draft",
];
const statuses = [
  "approved",
  "rejected",
  "partial",
  "pending_management",
  "purchased",
  "delivered_to_warehouse",
  "no_adjustment",
  "applied",
  "draft",
  "pending_review",
  "returned",
  "needs_review",
  "ocr_completed",
];
const reasons = [
  "FORBIDDEN",
  "UNAUTHORIZED",
  "BAD_REQUEST",
  "CONFLICT",
  "NOT_FOUND",
  "RPC_ERROR",
  "CONFIRMATION_REQUIRED",
  "PENDING_EFFECTS",
  "RELINK_REQUIRED",
  "PARTIAL",
  "INCOMPLETE",
  "NO_NEW_DRAFT",
  "DECLINED",
];
const externalStatuses = [
  external.WAITING_DELEGATE_RECEIPT,
  external.WAITING_WAREHOUSE_PREPARATION,
  external.WAITING_GATE_EXIT,
  external.PURCHASE_CYCLE,
  external.WAITING_WAREHOUSE_RECEIPT,
  external.WAITING_TECHNICIAN_HANDOVER,
  external.DELIVERED_FOR_REINSTALL,
  "under_inspection",
  "route_A",
  "route_B",
  "route_C",
];
// Warehouse handoffs were reviewed in an earlier batch and keep their contracts.
const scheduled = (path: string) =>
  path.startsWith("pmv2.") && !path.startsWith("pmv2.warehouse.");
const policies: AuditPolicies = Object.fromEntries(
  Object.entries(bindings).map(([path, binding]) => {
    const organization = organizationRule(path);
    const rule =
      catalogRule(path) ??
      assetRule(path) ??
      organization ??
      improvementRule(path) ??
      pscmRule(path) ??
      (path === preparationRule.path
        ? preparationRule
        : path === overrideRule.path
          ? overrideRule
          : undefined);
    return [
      path,
      {
        category: "transaction",
        entityType: binding.entityType,
        statuses: rule
          ? [rule.status]
          : scheduled(path)
            ? pmv2Statuses
            : path.startsWith("externalMaintenance.")
              ? externalStatuses
              : path.startsWith("tickets.")
                ? ticketStatuses
                : binding.entityType === "ticket_team_assignment"
                  ? assignmentStates
                  : statuses,
        reasons:
          path === "transfers.createBatch"
            ? [...reasons, "ALL_ITEMS_FAILED"]
            : organization?.canBeUnchanged
              ? [...reasons, "NO_CHANGE"]
              : reasons,
      },
    ];
  })
);

function status(value: unknown) {
  return typeof value === "string" && statuses.includes(value)
    ? value
    : undefined;
}
// Only the reviewed procedures with a top-level replay key. A trace is a grouping
// hint, never a deduplication decision or evidence of a second stock movement.
const withOperationKey = new Set([
  "operationalIssues.create",
  "operationalIssues.createPrepared",
  "operationalIssues.issue",
  "operationalIssues.issuePrepared",
  "operationalIssues.returnMaterial",
  "supplierReturns.create",
  "supplierReturns.command",
  "supplierReturns.chooseReplacement",
  "supplierReturns.cancelAfterRefund",
  "supplierReturns.confirmRefund",
  "delegatePricingBundles.approveAccounting",
  "delegatePricingBundles.approveManagement",
  "purchaseOrders.deliverInventoryBook",
  "ticketTeamExecution.beginMaterialNeed",
  "ticketTeamExecution.endVisit",
  "ticketTeamExecution.outcome",
  "ticketTeamExecution.provide",
  "ticketTeamExecution.registerMaterialNeed",
  "ticketTeamExecution.request",
  "ticketTeamExecution.resolve",
  "ticketTeamExecution.resumeItem",
  "ticketTeamExecution.review",
  "ticketTeamExecution.startItem",
  "ticketTeamExecution.issue",
  "ticketTeamExecution.transferFromForm",
  "ticketTeamExecution.receive",
  "ticketTeamExecution.purchaseReceipt",
  "ticketTeamExecution.returnMaterial",
  "pscmFulfillment.issue",
]);

function operationTrace(actorId: number, path: string, value: unknown) {
  if (typeof value !== "string") return;
  // ExecutionPanel prefixes its UUIDs. Hash the full key, prefix included.
  const candidate =
    path.startsWith("ticketTeamExecution.") && value.startsWith("mtt:")
      ? value.slice(4)
      : value;
  if (
    candidate.length !== 36 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      candidate
    )
  )
    return;
  // UUIDv8, derived from a scoped digest. Never persist the actual replay key.
  const digest = createHash("sha256")
    .update(
      [
        "cmms.audit.v1",
        actorId,
        path,
        path === "pscmFulfillment.issue" ? value.toLowerCase() : value,
      ].join("/")
    )
    .digest();
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  return [
    digest.toString("hex", 0, 4),
    digest.toString("hex", 4, 6),
    digest.toString("hex", 6, 8),
    digest.toString("hex", 8, 10),
    digest.toString("hex", 10, 16),
  ].join("-");
}

function draftStatus(path: string, version: number | undefined, data: unknown) {
  switch (path) {
    case "inventoryCount.saveSettlementDraft":
      // An edited returned draft can retain its previous state.
      return version === 1 ? "draft" : undefined;
    case "inventoryCount.submitSettlementDraft":
      return "pending_review";
    case "inventoryCount.returnSettlementDraft":
    case "inventoryCount.requestCountCorrection":
      return "returned";
    case "inventoryCount.approveSettlementDraft":
      if (field(data, "noAdjustment") === true) return "no_adjustment";
      if (id(field(data, "settlementId"))) return "applied";
  }
}

// The inspection decision and draft flag are the only extra input codes used.
// Capture constants only, then apply them solely after a successful response.
function inspectionDecision(path: string, input: unknown) {
  if (path === "tickets.reviewInspection") {
    const action = field(input, "action");
    if (action === "approve") return inspection.APPROVED;
    if (action === "return_for_correction")
      return inspection.RETURNED_FOR_CORRECTION;
  }
  if (
    path === "tickets.inspectTicket" &&
    field(input, "submissionMode") === "save_draft"
  )
    return "draft";
}

function ticketAfter(path: string, data: unknown, decision?: string) {
  if (Object.hasOwn(ticketTransitions, path))
    return {
      status: ticketTransitions[path as keyof typeof ticketTransitions],
    };
  if (decision) return { status: decision };
  if (path === "tickets.inspectTicket") {
    const status = field(data, "workflowStatus");
    if (
      status === inspection.APPROVED ||
      status === inspection.SUBMITTED_FOR_REVIEW
    )
      return { status };
  }
  if (path === "tickets.recordItExecutionOutcome") {
    const status = field(data, "status");
    if (
      status === "closed" ||
      status === "work_approved" ||
      status === "in_progress"
    )
      return { status };
  }
  if (
    path === "tickets.transferItTicket" ||
    path === "tickets.createDepartmentTask"
  ) {
    const assigneeId = id(
      field(
        data,
        path === "tickets.transferItTicket" ? "managerId" : "autoAssignedToId"
      )
    );
    if (assigneeId) return { assigneeId };
  }
}

function after(
  path: string,
  binding: Binding,
  data: unknown,
  decision?: string
) {
  if (path.startsWith("tickets.")) return ticketAfter(path, data, decision);
  const read = (key: string) => field(data, key);
  if (binding.entityType === "ticket_team_assignment") {
    if (path === "ticketTeamAssignments.assign") {
      const existing = read("alreadyExisting");
      return typeof existing === "boolean"
        ? { status: existing ? "existing" : "created" }
        : undefined;
    }
    // These are assignment stages, not the state of the ticket or the visit.
    const stage = read("stage");
    const state =
      typeof stage === "string" && Object.hasOwn(teamStages, stage)
        ? stage
        : undefined;
    const rev = revision(read("revision"));
    if (state !== undefined || rev !== undefined)
      return { status: state, revision: rev };
  }
  if (binding.entityType === "settlement_draft") {
    const version = revision(read("version"));
    const state = draftStatus(path, version, data);
    if (version !== undefined || state)
      return { revision: version, status: state };
  }
  if (
    path === "purchaseSpecifications.decide" ||
    path === "supplierReturns.command"
  ) {
    const rev = revision(read("revision"));
    const state =
      path === "purchaseSpecifications.decide"
        ? status(read("status"))
        : undefined;
    if (rev !== undefined || state) return { revision: rev, status: state };
  }
  if (
    path === "purchaseOrders.assignOwnDelegateItem" ||
    path === "purchaseOrders.resolveDelegateChange"
  ) {
    const assigneeId = id(read("delegateId"));
    if (assigneeId) return { assigneeId };
  }
  if (binding.entityType === "count_item") {
    const quantity = read("countedQuantity");
    if (typeof quantity === "number" && Number.isFinite(quantity))
      return { quantity };
  }
  if (
    binding.entityType === "pricing_bundle" ||
    binding.entityType === "package_submission" ||
    path === "invoiceDraft.analyzeAndSave"
  ) {
    const state = status(read("status"));
    if (state) return { status: state };
  }
  if (
    path === "purchaseOrders.confirmItemPurchase" ||
    path === "purchaseOrders.confirmDeliveryToWarehouse"
  ) {
    const state = status(read("itemStatus"));
    if (state) return { status: state };
  }
}
function incomplete(path: string, data: unknown) {
  if (field(data, "requiresRelink") === true) return "RELINK_REQUIRED";
  if (field(data, "partial") === true) return "PARTIAL";
  if (
    field(data, "effectsDone") === false ||
    (path === "delegatePricingBundles.retrySync" && data === false)
  )
    return "PENDING_EFFECTS";
  if (field(data, "confirmationRequired") === true)
    return "CONFIRMATION_REQUIRED";
  if (field(data, "completed") === false || field(data, "linked") === false)
    return "INCOMPLETE";
  if (data === false || field(data, "success") === false) return "DECLINED";
  if (path.startsWith("tickets.")) {
    if (path === "tickets.triageMulti")
      return id(field(data, "departmentsCreated")) ? undefined : "INCOMPLETE";
    if (
      path !== "tickets.create" &&
      path !== "tickets.createTicket" &&
      field(data, "success") !== true
    )
      return "INCOMPLETE";
    if (
      path === "tickets.closeParentTicket" &&
      !id(field(data, "subTicketCount"))
    )
      return "INCOMPLETE";
  }
}

// The selected route and the actual recipient are not echoed by the router.
// Retain only these validated scalars, never a reason, name, attachment or request object.
function externalInput(path: string, input: unknown) {
  if (path === "externalMaintenance.decideRouteReview") {
    const route = field(input, "path");
    if (route === "A" || route === "B" || route === "C")
      return { status: "route_" + route };
  }
  if (path === "externalMaintenance.handoverByWarehouse") {
    const recipientId = id(field(input, "actualRecipientId"));
    if (recipientId) return { recipientId };
  }
}

// Accept only references generated for this job and document kind.
// An old exit document may be absent on a delegate's decision.
function externalDocument(
  key: string | undefined,
  jobId: number,
  reference?: string
) {
  if (!reference) return;
  if (key === "poNumber")
    return /^PR-(?:\d{4}-\d+|\d{2}-\d{3,10})$/.test(reference) ? reference : undefined;
  const expected =
    key === "exitDocumentNumber"
      ? "OUT"
      : key === "returnDocumentNumber"
        ? "RET"
        : key === "handoverDocumentNumber"
          ? "HND"
          : undefined;
  // For compact codes the store verifies the job association in the INSERT.
  if (expected && /^EXT-(OUT|RET|HND)-\d{2}-\d{3,10}$/.exec(reference)?.[1] === expected) return reference;
  const match = /^EXT-(OUT|RET|HND)-\d{4}-(\d+)$/.exec(reference);
  if (match && match[1] === expected && Number(match[2]) === jobId)
    return reference;
}

function externalAfter(
  path: string,
  data: unknown,
  selection: ReturnType<typeof externalInput>,
  reference?: string
) {
  // Preparation and delegate decisions return a snapshot instead of success.
  if (
    path === "externalMaintenance.prepareByWarehouse" ||
    path === "externalMaintenance.decideDelegateReceipt"
  ) {
    const rev = id(field(data, "preparationRevision"));
    const assigneeId = id(field(data, "delegateId"));
    if (!rev || !assigneeId) return;
    if (path === "externalMaintenance.prepareByWarehouse") {
      if (!reference) return;
      return {
        status: external.WAITING_DELEGATE_RECEIPT,
        revision: rev,
        assigneeId,
      };
    }
    const status = field(data, "status");
    if (
      status === external.WAITING_GATE_EXIT ||
      status === external.WAITING_WAREHOUSE_PREPARATION
    )
      return { status, revision: rev, assigneeId };
    return;
  }
  if (field(data, "success") !== true) return;
  switch (path) {
    case "externalMaintenance.returnForRouteReview":
      return { status: "under_inspection" };
    case "externalMaintenance.decideRouteReview":
      if (selection?.status) return { status: selection.status };
      return;
    case "externalMaintenance.approveGateExit":
      if (reference && id(field(data, "purchaseOrderId")))
        return { status: external.PURCHASE_CYCLE };
      return;
    case "externalMaintenance.approveGateEntry":
      return { status: external.WAITING_WAREHOUSE_RECEIPT };
    case "externalMaintenance.receiveByWarehouse":
      if (reference) return { status: external.WAITING_TECHNICIAN_HANDOVER };
      return;
    case "externalMaintenance.handoverByWarehouse":
      if (reference && selection?.recipientId)
        return {
          status: external.DELIVERED_FOR_REINSTALL,
          recipientId: selection.recipientId,
        };
  }
}

export function createTransactionObserver(writer: Writer, clock?: AuditClock) {
  const audit = createTimestampAudit({
    enabled: true,
    policies: {
      ...policies,
      ...accountPolicies,
      ...authenticationPolicies,
      ...catalogTokenPolicies,
      ...pushPolicies,
      ...backupPolicies,
    },
    clock,
  });
  return function begin(
    path: string,
    actor: Actor | null | undefined,
    sessionTraceId?: string
  ) {
    const authentication = authenticationAction(path);
    if (authentication) {
      // No input or client gesture is needed for authentication. In particular,
      // do not link a login attempt to any account that was signed in earlier.
      const principal =
        authentication !== "auth.login" && actor?.isActive === 1
          ? { kind: "user" as const, id: actor.id, role: actor.role }
          : { kind: "anonymous" as const };
      const attempt = audit.begin(path, { actor: principal });
      let done = false;
      return {
        capture: undefined,
        finish(result: RpcResult) {
          if (done) return;
          done = true;
          try {
            const event = attempt.finish(
              authenticationDetails(authentication, result, principal.id)
            );
            if (event.state === "ready") writer.enqueue(event);
            else writer.warn("invalid");
          } catch {
            writer.warn("invalid");
          }
        },
      };
    }
    const account = accountAction(path);
    const token = catalogTokenAction(path);
    const push = pushAction(path);
    const backup = backupAction(path);
    if (
      !actor ||
      actor.isActive !== 1 ||
      (!account && !token && !push && !backup && !Object.hasOwn(bindings, path))
    )
      return;
    const binding = bindings[path]!;
    const attempt = audit.begin(path, {
      actor: { kind: "user", id: actor.id, role: actor.role },
      sessionTraceId: token || push || backup ? undefined : sessionTraceId,
    });
    const withKey = withOperationKey.has(path);
    const actorId = actor.id;
    let correlationId: string | undefined;
    let inputId: number | undefined;
    let transferItemCount: number | undefined;
    let sourceDeliveryId: number | undefined;
    let decision: string | undefined;
    let selection: ReturnType<typeof externalInput>;
    const catalog = catalogRule(path);
    let catalogMeta: ReturnType<typeof catalogInput> = {};
    const asset = assetRule(path);
    let assetMeta: ReturnType<typeof assetInput> = {};
    const organization = organizationRule(path);
    let organizationMeta: ReturnType<typeof organizationInput> = {};
    const improvement = improvementRule(path);
    let improvementMeta: ReturnType<typeof improvementInput> = {};
    let preparation: ReturnType<typeof preparationInput>;
    let override: ReturnType<typeof overrideInput>;
    const scheduledAction = scheduled(path);
    let planInput: ReturnType<typeof pmv2Input> = {};
    let finished = false;

    function capture(input: unknown) {
      try {
        if (path === "transfers.createBatch") {
          const items = field(input, "items");
          transferItemCount = Array.isArray(items)
            ? id(field(items, "length"))
            : undefined;
        }
        if (path === "operationalIssues.returnMaterial")
          sourceDeliveryId = id(field(input, "deliveryDocumentId"));
        if (binding.source === "input")
          inputId = id(
            binding.key === "$value" ? input : field(input, binding.key)
          );
        if (catalog) catalogMeta = catalogInput(path, input);
        if (asset) assetMeta = assetInput(path, input);
        if (organization) organizationMeta = organizationInput(path, input);
        if (improvement) improvementMeta = improvementInput(path, input);
        if (path === preparationRule.path)
          preparation = preparationInput(input);
        if (path === overrideRule.path) override = overrideInput(input);
        if (scheduledAction) planInput = pmv2Input(path, input);
        if (
          path === "tickets.reviewInspection" ||
          path === "tickets.inspectTicket"
        )
          decision = inspectionDecision(path, input);
        if (
          path === "externalMaintenance.decideRouteReview" ||
          path === "externalMaintenance.handoverByWarehouse"
        )
          selection = externalInput(path, input);
        if (withKey)
          correlationId = operationTrace(
            actorId,
            path,
            field(input, "operationKey")
          );
      } catch {
        inputId = undefined;
        transferItemCount = undefined;
        sourceDeliveryId = undefined;
        decision = undefined;
        selection = undefined;
        catalogMeta = {};
        assetMeta = {};
        organizationMeta = {};
        improvementMeta = {};
        preparation = undefined;
        override = undefined;
        planInput = {};
        correlationId = undefined;
      }
    }
    function details(result: RpcResult) {
      // A denied or rejected request cannot prove a client-provided entity identifier.
      if (!result.ok) {
        const code = result.error?.code;
        const denied = code === "UNAUTHORIZED" || code === "FORBIDDEN";
        return {
          outcome: denied ? ("denied" as const) : ("failure" as const),
          reasonCode:
            denied ||
            code === "BAD_REQUEST" ||
            code === "NOT_FOUND" ||
            code === "CONFLICT"
              ? code
              : "RPC_ERROR",
        };
      }
      const data = result.data;
      if (account) return accountDetails(account, data);
      if (token) return catalogTokenDetails(token, data, actorId);
      if (push) return pushDetails(push, data, actorId);
      if (backup) return backupDetails(backup, data, actorId);
      const entityId =
        binding.source === "keyed" || binding.source === "aggregate"
          ? undefined
          : binding.source === "input"
            ? inputId
            : binding.key === "$value" ||
                (path === "tickets.createTicket" && typeof data === "number")
              ? id(data)
              : id(field(data, binding.key));
      const reasonCode = incomplete(path, data);
      if (documentAction(path)) {
        if (reasonCode)
          return { outcome: "not_completed" as const, reasonCode, entityId };
        return documentDetails(path, entityId, data, sourceDeliveryId);
      }
      if (pscmRule(path)) {
        if (reasonCode)
          return { outcome: "not_completed" as const, reasonCode };
        return pscmDetails(path, entityId, data);
      }
      if (
        asset ||
        catalog ||
        organization ||
        improvement ||
        path === preparationRule.path ||
        path === overrideRule.path
      ) {
        if (reasonCode)
          return { outcome: "not_completed" as const, reasonCode };
        if (path === preparationRule.path)
          return preparationDetails(entityId, preparation, data);
        if (path === overrideRule.path)
          return overrideDetails(entityId, override, data);
        if (asset) return assetDetails(path, entityId, assetMeta, data);
        if (improvement)
          return improvementDetails(path, entityId, improvementMeta, data);
        if (organization)
          return organizationDetails(path, entityId, organizationMeta, data);
        return catalogDetails(path, entityId, catalogMeta, data, actorId);
      }
      if (scheduledAction) {
        if (
          reasonCode &&
          !(
            path === "pmv2.technician.receiveReadyMaterial" &&
            reasonCode === "RELINK_REQUIRED"
          )
        )
          return { outcome: "not_completed" as const, reasonCode, entityId };
        return pmv2Details(path, entityId, planInput, data, actorId);
      }
      const ref =
        reasonCode === "RELINK_REQUIRED" &&
        path === "pmv2.warehouse.issueReadyRequirement"
          ? "pendingDeliveryNumber"
          : binding.reference;
      const reference = ref && auditReference.safeParse(field(data, ref));
      const referenceNumber =
        path === "purchaseOrders.delete" && entityId && !reasonCode
          ? deletedOrderNumber(data, actorId, entityId)
          : reference && reference.success ? reference.data : undefined;
      if (
        path === "transfers.createBatch" ||
        path === "purchasePackages.submitPackageBatch"
      ) {
        const counts =
          !entityId || reasonCode
            ? undefined
            : path === "transfers.createBatch"
              ? transferCounts(data, transferItemCount)
              : packageCounts(data);
        if (!counts)
          return {
            outcome: "not_completed" as const,
            reasonCode: "INCOMPLETE",
            entityId,
          };
        const counted = { entityId, referenceNumber, batchCounts: counts };
        if ("succeededItems" in counts && counts.succeededItems === 0)
          return {
            ...counted,
            outcome: "failure" as const,
            reasonCode: "ALL_ITEMS_FAILED",
          };
        const partial =
          "failedItems" in counts
            ? counts.failedItems > 0
            : counts.skippedOrders > 0;
        return partial
          ? {
              ...counted,
              outcome: "not_completed" as const,
              reasonCode: "PARTIAL",
            }
          : { ...counted, outcome: "success" as const };
      }
      if (path.startsWith("externalMaintenance.")) {
        // In particular, the outside-team prompt is an incomplete attempt.
        if (reasonCode)
          return { outcome: "not_completed" as const, reasonCode, entityId };
        if (!entityId) return;
        const document = externalDocument(ref, entityId, referenceNumber);
        const snapshot = externalAfter(path, data, selection, document);
        if (!snapshot)
          return {
            outcome: "not_completed" as const,
            reasonCode: "INCOMPLETE",
            entityId,
          };
        return {
          outcome: "success" as const,
          entityId,
          referenceNumber: document,
          after: snapshot,
        };
      }
      if (reasonCode)
        return {
          outcome: "not_completed" as const,
          reasonCode,
          entityId,
          referenceNumber,
        };
      if (!entityId) return;
      return {
        outcome: "success" as const,
        entityId,
        referenceNumber,
        after: after(path, binding, data, decision),
      };
    }
    function finish(result: RpcResult) {
      if (finished) return;
      finished = true;
      try {
        const outcome = details(result);
        if (!outcome) return writer.warn("unlinked");
        const event = attempt.finish({
          ...outcome,
          correlationId:
            outcome.outcome === "denied" ? undefined : correlationId,
        });
        if (event.state === "ready") writer.enqueue(event);
        else writer.warn("invalid");
      } catch {
        writer.warn("invalid");
      }
    }
    // Sensitive actions do not request raw input.
    if (account || token || push || backup)
      return { capture: undefined, finish };
    return {
      capture:
        catalog ||
        scheduledAction ||
        path === "assets.addSparePart" ||
        path === "sections.create" ||
        path === "transfers.createBatch" ||
        path === preparationRule.path ||
        binding.source === "input" ||
        withKey
          ? capture
          : undefined,
      finish,
    };
  };
}

// This router can create the batch header even when every row fails. Count
// independent rows (including repeated items), never quantities or lot data.
function transferCounts(data: unknown, expected: number | undefined) {
  const results = field(data, "results");
  if (
    !expected ||
    expected > 20 ||
    !Array.isArray(results) ||
    results.length !== expected
  )
    return;
  let succeededItems = 0;
  for (let i = 0; i < expected; i++) {
    const success = field(field(results, String(i)), "success");
    if (typeof success !== "boolean") return;
    if (success) succeededItems++;
  }
  return {
    totalItems: expected,
    succeededItems,
    failedItems: expected - succeededItems,
  };
}

// Only orders visible to this submission appear in the reply. A skipped order
// may have no ready items. The independent PDF archive warning is not a skip.
function packageCounts(data: unknown) {
  const sent = field(data, "sent"),
    skipped = field(data, "skipped");
  if (
    field(data, "success") !== true ||
    !Array.isArray(sent) ||
    !sent.length ||
    !Array.isArray(skipped)
  )
    return;
  for (let i = 0; i < sent.length; i++) {
    const row = field(sent, String(i));
    if (!id(field(row, "batchId")) || !id(field(row, "itemCount"))) return;
  }
  for (let i = 0; i < skipped.length; i++) {
    const number = field(field(skipped, String(i)), "poNumber");
    if (typeof number !== "string" || !number.trim()) return;
  }
  return {
    totalOrders: sent.length + skipped.length,
    sentOrders: sent.length,
    skippedOrders: skipped.length,
  };
}
