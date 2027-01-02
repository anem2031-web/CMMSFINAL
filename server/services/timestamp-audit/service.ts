import { annualReference } from "../../../shared/document-reference";
import { randomUUID } from "node:crypto";
import {
  backupAction,
  backupPolicies,
  backupSnapshot,
  validBackupResult,
} from "./backups";
import {
  pushAction,
  pushPolicies,
  pushSnapshot,
  validPushResult,
} from "./push-subscriptions";
import {
  catalogTokenAction,
  catalogTokenSnapshot,
  validCatalogTokenResult,
  catalogTokenPolicies,
} from "./catalog-tokens";
import {
  authenticationAction,
  authenticationActor,
  authenticationPolicies,
  authenticationSchema,
  loginSnapshot,
} from "./authentication";
import {
  accountAction,
  accountSchema,
  validAccountResult,
} from "./account-changes";
import { pscmRules, pscmRule } from "./pscm";
import { preparationRule } from "./supply-preparation";
import { overrideRule } from "./manual-translation";
import { assetRule, assetRules } from "./assets";
import { organizationRule, organizationRules } from "./organization";
import {
  improvementReference,
  improvementRule,
  improvementRules,
} from "./improvement";
import { catalogRule, catalogRules, validCatalogSnapshot } from "./catalog";
import { z } from "zod";
import { pmv2KeyedTarget } from "./pmv2";
import { APP_ROLE } from "../../../shared/roles";
import { type AuditClock, MAX_UTC_MS, startTiming, systemClock } from "./clock";
import { type AuditExecutor, appendEvent } from "./store";

const id = z.number().int().positive().safe();
const code = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/);
// A policy is a server-side constant selected at the call site. Never accept a policy from a client.
const policySchema = z.strictObject({
  category: z.enum([
    "transaction",
    "sensitive",
    "document",
    "activity",
    "service",
    "system",
  ]),
  entityType: code,
  statuses: z.array(code).max(100).optional(),
  reasons: z.array(code).max(100).optional(),
  tabs: z.array(code).max(100).optional(),
});

const contextSchema = z.strictObject({
  actor: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("user"),
      id: id.max(2147483647),
      role: z.enum(APP_ROLE),
    }),
    z.strictObject({ kind: z.literal("system") }),
    z.strictObject({ kind: z.literal("anonymous") }),
  ]),
  correlationId: z.uuid().optional(),
  sessionTraceId: z.uuid().optional(),
  // A bad client clock must not suppress the authoritative server record.
  eventMs: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_UTC_MS)
    .optional()
    .catch(undefined),
  tabCode: code.optional(),
});

// No payloads, arbitrary JSON, free text, URLs, cookies or raw errors.
const values = z.strictObject({
  status: code.optional(),
  quantity: z.number().finite().optional(),
  recipientId: id.nullable().optional(),
  assigneeId: id.nullable().optional(),
  revision: z.number().int().nonnegative().optional(),
});
export const auditReference = z
  .string()
  .max(120)
  .refine(ref => /^[A-Z]{2,8}(?:-[A-Z]{2,8})?-\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(ref) || annualReference.test(ref));
const resultSchema = z.strictObject({
  correlationId: z.uuid().optional(),
  outcome: z.enum(["success", "failure", "denied", "not_completed"]),
  reasonCode: code.optional(),
  entityId: id.optional(),
  referenceNumber: auditReference.optional(),
  before: values.optional(),
  after: values.optional(),
});

// Extend only the reviewed actions. All other events retain their original
// reference, positive ID and snapshot validation.
const counter = z.number().int().nonnegative().safe();
const sweepResult = resultSchema.extend({
  after: z
    .strictObject({
      status: z.literal("alerts_checked"),
      checkedTasks: counter,
      delivered: counter,
    })
    .refine(row => row.checkedTasks > 0 || row.delivered === 0)
    .optional(),
});
const planItemResult = resultSchema.extend({
  after: z
    .strictObject({
      status: z.enum(["item_added", "item_updated"]),
      planId: id,
    })
    .optional(),
});
const programTargetResult = resultSchema.extend({
  after: z
    .strictObject({
      status: z.enum([
        "site_target_added",
        "section_target_added",
        "asset_target_added",
      ]),
      programId: id,
    })
    .optional(),
});
const checklistItemCreation = resultSchema.extend({
  after: z
    .strictObject({
      status: z.literal("checklist_item_created"),
      checklistId: id,
    })
    .optional(),
});
const schedulerResult = resultSchema.extend({
  after: values
    .extend({
      createdTasks: counter,
      existingTasks: counter,
      createdTaskItems: counter,
    })
    .optional(),
});
const visitResult = resultSchema.extend({
  after: values
    .extend({
      visitId: id,
      pendingReturnQuantity: z.number().finite().nonnegative().optional(),
    })
    .optional(),
});
const slaResult = resultSchema.extend({
  referenceNumber: z
    .string()
    .max(120)
    .refine(ref =>
      pmv2KeyedTarget("pmv2.monitoring.updateSlaRule", "pmv2_sla_rule", ref)
    )
    .optional(),
});

const actionValidators = new Map(
  [
    ...Object.entries(catalogRules),
    ...Object.entries(assetRules),
    ...Object.entries(organizationRules),
    ...Object.entries(improvementRules),
    ...Object.entries(pscmRules),
    ...Object.entries({
      [preparationRule.path]: preparationRule,
      [overrideRule.path]: overrideRule,
    }),
  ].map(([path, rule]) => [
    path,
    resultSchema.extend({
      before: z.never().optional(),
      referenceNumber:
        path === "improvementIdeas.create"
          ? improvementReference.optional()
          : (pscmRule(path)?.reference ?? z.never()).optional(),
      after: rule.after.optional(),
    }),
  ])
);
function resultValidator(action: string) {
  if (authenticationAction(action)) return authenticationSchema;
  const backup = backupAction(action);
  if (backup)
    return resultSchema.extend({
      entityId: id.max(2147483647).optional(),
      before: z.never().optional(),
      referenceNumber: z.never().optional(),
      correlationId: z.never().optional(),
      after: backupSnapshot(backup).optional(),
    });
  const push = pushAction(action);
  if (push)
    return resultSchema
      .extend({
        entityId: z.never().optional(),
        before: z.never().optional(),
        referenceNumber: z.never().optional(),
        correlationId: z.never().optional(),
        after: pushSnapshot(push).optional(),
      })
      .refine(result => validPushResult(push, result));
  const token = catalogTokenAction(action);
  if (token)
    return resultSchema.extend({
      entityId: id.max(2147483647).optional(),
      before: z.never().optional(),
      referenceNumber: z.never().optional(),
      correlationId: z.never().optional(),
      after: catalogTokenSnapshot(token).optional(),
    });
  const account = accountAction(action);
  if (account)
    return resultSchema.extend({
      entityId: id.max(2147483647).optional(),
      before: z.never().optional(),
      referenceNumber: z.never().optional(),
      after: accountSchema(account).optional(),
    });
  const actionValidator = actionValidators.get(action);
  if (actionValidator) return actionValidator;
  switch (action) {
    case "transfers.createBatch":
      return transferBatchResult;
    case "purchasePackages.submitPackageBatch":
      return purchaseBatchResult;
    case "pmv2.monitoring.runAlertSweep":
      return sweepResult;
    case "pmv2.simplified.addItem":
    case "pmv2.simplified.updateItem":
      return planItemResult;
    case "pmv2.programs.targets.add":
      return programTargetResult;
    case "pmv2.checklists.items.create":
      return checklistItemCreation;
    case "pmv2.monitoring.updateSlaRule":
      return slaResult;
    case "pmv2.scheduler.runForDate":
      return schedulerResult;
    case "pmv2.technician.startItem":
    case "pmv2.technician.resumeItem":
    case "pmv2.technician.submitBasicResult":
    case "pmv2.technician.submitDependencyResult":
      return visitResult;
    default:
      return resultSchema;
  }
}

export type AuditPolicies = Readonly<
  Record<string, z.input<typeof policySchema>>
>;
type Context = z.input<typeof contextSchema>;
type Result =
  | z.input<typeof transferBatchResult>
  | z.input<typeof purchaseBatchResult>
  | z.input<typeof resultSchema>
  | z.input<typeof authenticationSchema>;
type EventTiming = ReturnType<ReturnType<typeof startTiming>>;
export type AuditEvent = Readonly<
  EventTiming & {
    eventId: string;
    correlationId: string;
    sessionTraceId: string | null;
    actorKind: Context["actor"]["kind"];
    userId: number | null;
    roleSnapshot: string | null;
    category: z.input<typeof policySchema>["category"];
    module: string;
    action: string;
    tabCode: string | null;
    entityType: string;
    entityId: number | null;
    referenceNumber: string | null;
    outcome: Result["outcome"];
    reasonCode: string | null;
    beforeJson: string | null;
    afterJson: string | null;
  }
>;
type Ready = {
  state: "ready";
  event: AuditEvent;
  appendTo: (db: AuditExecutor) => ReturnType<typeof appendEvent>;
};
type Completed = Ready | { state: "disabled" | "invalid" };
type Attempt = { finish: (result: Result) => Completed };
type Config = {
  enabled?: boolean;
  policies?: AuditPolicies;
  clock?: AuditClock;
};

const disabled: Attempt = { finish: () => ({ state: "disabled" }) };
const invalid: Attempt = { finish: () => ({ state: "invalid" }) };

// A single attempt has a single immutable outcome. Retrying delivery reuses its eventId.
// Capture the actor from the authenticated server context, not the role projected in the UI.
export function createTimestampAudit(config: Config = {}) {
  const clock = config.clock ?? systemClock;
  function begin(action: string, context: Context): Attempt {
    if (config.enabled !== true) return disabled;
    try {
      const stop = startTiming(clock);
      if (
        !config.policies ||
        !Object.hasOwn(config.policies, action) ||
        action.length > 140 ||
        !/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*){1,5}$/.test(action)
      )
        return invalid;
      const policy = policySchema.parse(config.policies[action]);
      const ctx = contextSchema.parse(context);
      const token = catalogTokenAction(action);
      const backup = backupAction(action);
      const push = pushAction(action);
      const sensitivePolicy = token
        ? catalogTokenPolicies[token]
        : push
          ? pushPolicies[push]
          : backup
            ? backupPolicies[backup]
            : undefined;
      if (
        sensitivePolicy &&
        (policy.category !== "sensitive" ||
          policy.entityType !== sensitivePolicy.entityType ||
          ctx.actor.kind !== "user" ||
          ctx.correlationId ||
          ctx.sessionTraceId ||
          ctx.eventMs !== undefined ||
          ctx.tabCode)
      )
        return invalid;
      const auth = authenticationAction(action);
      if (
        auth &&
        (policy.category !== "sensitive" ||
          policy.entityType !== authenticationPolicies[auth].entityType ||
          ctx.actor.kind === "system" ||
          ctx.correlationId ||
          ctx.sessionTraceId ||
          ctx.eventMs !== undefined ||
          ctx.tabCode)
      )
        return invalid;
      const account = accountAction(action);
      if (
        account &&
        (ctx.actor.kind !== "user" ||
          policy.category !== "sensitive" ||
          policy.entityType !== "user")
      )
        return invalid;
      if (ctx.tabCode && !policy.tabs?.includes(ctx.tabCode)) return invalid;
      if (policy.category === "transaction" && ctx.actor.kind === "anonymous")
        return invalid;
      if (policy.category === "system" && ctx.actor.kind !== "system")
        return invalid;
      const eventId = randomUUID();
      const module = code.parse(action.split(".")[0]);
      let completed: Completed | undefined;
      const complete = (input: Result): Completed => {
        const timing = stop(ctx.eventMs);
        const result = resultValidator(action).parse(input);
        const actor = auth
          ? authenticationActor(auth, ctx.actor, result)
          : ctx.actor;
        if (!actor) return { state: "invalid" };
        if (
          backup &&
          (actor.kind !== "user" ||
            !validBackupResult(backup, actor.role, result))
        )
          return { state: "invalid" };
        if (
          token &&
          (actor.kind !== "user" ||
            !validCatalogTokenResult(token, actor.role, result))
        )
          return { state: "invalid" };
        if (account && !validAccountResult(result)) return { state: "invalid" };
        const catalog = catalogRule(action);
        const organization = organizationRule(action);
        const pscm = pscmRule(action);
        if (
          pscm &&
          (policy.entityType !== pscm.entityType ||
            (result.outcome === "success"
              ? !result.entityId ||
                !result.after ||
                (action === "pscmFulfillment.issue" && !result.referenceNumber)
              : result.entityId !== undefined ||
                result.referenceNumber !== undefined))
        )
          return { state: "invalid" };
        const targetRule =
          action === preparationRule.path
            ? preparationRule
            : action === overrideRule.path
              ? overrideRule
              : undefined;
        if (
          targetRule &&
          (policy.entityType !== targetRule.entityType ||
            (result.outcome === "success"
              ? !result.entityId || !result.after
              : result.entityId !== undefined))
        )
          return { state: "invalid" };
        if (
          improvementRule(action) &&
          (policy.entityType !== "improvement_idea" ||
            (result.outcome === "success"
              ? !result.entityId ||
                !result.after ||
                (action === "improvementIdeas.create" &&
                  !result.referenceNumber)
              : result.entityId !== undefined ||
                result.referenceNumber !== undefined))
        )
          return { state: "invalid" };
        const aggregateType = catalog?.aggregateType;
        if (
          aggregateType &&
          (policy.entityType !== aggregateType || result.entityId !== undefined)
        )
          return { state: "invalid" };
        const keyed =
          action === "pmv2.monitoring.runAlertSweep" ||
          action === "pmv2.monitoring.updateSlaRule" ||
          action === "pmv2.reports.clearReview" ||
          action === "pmv2.scheduler.runForDate";
        if (
          keyed &&
          (result.entityId !== undefined ||
            (result.referenceNumber !== undefined &&
              !pmv2KeyedTarget(
                action,
                policy.entityType,
                result.referenceNumber
              )))
        )
          return { state: "invalid" };
        if (result.outcome === "success") {
          if (
            result.reasonCode ||
            ((assetRule(action) || organization) &&
              (!result.entityId || !result.after)) ||
            (catalog &&
              (!result.after ||
                !validCatalogSnapshot(
                  action,
                  result.entityId,
                  result.after,
                  ctx.actor.kind === "user" ? ctx.actor.id : undefined
                ))) ||
            ((action === "pmv2.monitoring.runAlertSweep" ||
              action === "pmv2.checklists.items.create") &&
              !result.after) ||
            (policy.category === "transaction" &&
              !aggregateType &&
              (keyed ? !result.referenceNumber : !result.entityId))
          )
            return { state: "invalid" };
        } else if (
          !result.reasonCode ||
          !policy.reasons?.includes(result.reasonCode) ||
          (organization &&
            result.reasonCode === "NO_CHANGE" &&
            (!organization.canBeUnchanged ||
              result.outcome !== "not_completed" ||
              !result.entityId)) ||
          result.after
        ) {
          return { state: "invalid" };
        }
        for (const snapshot of [result.before, result.after]) {
          if (snapshot?.status && !policy.statuses?.includes(snapshot.status))
            return { state: "invalid" };
        }
        const event: AuditEvent = Object.freeze({
          ...timing,
          eventId,
          correlationId: ctx.correlationId ?? result.correlationId ?? eventId,
          sessionTraceId: ctx.sessionTraceId ?? null,
          actorKind: actor.kind,
          userId: actor.kind === "user" ? actor.id : null,
          roleSnapshot: actor.kind === "user" ? actor.role : null,
          category: policy.category,
          module,
          action,
          tabCode: ctx.tabCode ?? null,
          entityType: policy.entityType,
          entityId: result.entityId ?? null,
          referenceNumber: result.referenceNumber ?? null,
          outcome: result.outcome,
          reasonCode: result.reasonCode ?? null,
          beforeJson: result.before ? JSON.stringify(result.before) : null,
          afterJson:
            "batchCounts" in result && result.batchCounts
              ? JSON.stringify(result.batchCounts)
              : result.after
                ? JSON.stringify(
                    auth === "auth.login" ? loginSnapshot(timing) : result.after
                  )
                : null,
        });
        return {
          state: "ready",
          event,
          appendTo: db => appendEvent(db, event),
        };
      };
      return {
        finish(input) {
          try {
            completed ??= complete(input);
          } catch {
            completed = { state: "invalid" };
          }
          return completed;
        },
      };
    } catch {
      return invalid;
    }
  }
  return { begin };
}

// Counts are a strict, action-specific alternative to a state snapshot. The
// general ban on after/before data for unsuccessful operations stays intact.
const batchResult = resultSchema.extend({
  before: z.never().optional(),
  after: z.never().optional(),
  correlationId: z.never().optional(),
});
function uncountedBatch(result: z.infer<typeof batchResult>) {
  const { outcome, reasonCode, entityId, referenceNumber } = result;
  if (referenceNumber !== undefined) return false;
  if (outcome === "not_completed") return reasonCode === "INCOMPLETE";
  if (entityId !== undefined) return false;
  if (outcome === "denied")
    return reasonCode === "FORBIDDEN" || reasonCode === "UNAUTHORIZED";
  return (
    outcome === "failure" &&
    ["BAD_REQUEST", "CONFLICT", "NOT_FOUND", "RPC_ERROR"].includes(
      reasonCode ?? ""
    )
  );
}
const transferBatchResult = batchResult
  .extend({
    batchCounts: z
      .strictObject({
        totalItems: id.max(20),
        succeededItems: counter,
        failedItems: counter,
      })
      .optional(),
  })
  .refine(result => {
    const counts = result.batchCounts;
    if (!counts) return uncountedBatch(result);
    const { totalItems, succeededItems, failedItems } = counts;
    if (!result.entityId || totalItems !== succeededItems + failedItems)
      return false;
    if (!succeededItems)
      return (
        result.outcome === "failure" && result.reasonCode === "ALL_ITEMS_FAILED"
      );
    if (failedItems)
      return (
        result.outcome === "not_completed" && result.reasonCode === "PARTIAL"
      );
    return result.outcome === "success";
  });
const purchaseBatchResult = batchResult
  .extend({
    batchCounts: z
      .strictObject({ totalOrders: id, sentOrders: id, skippedOrders: counter })
      .optional(),
  })
  .refine(result => {
    const counts = result.batchCounts;
    if (!counts) return uncountedBatch(result);
    const { totalOrders, sentOrders, skippedOrders } = counts;
    if (!result.entityId || totalOrders !== sentOrders + skippedOrders)
      return false;
    return skippedOrders
      ? result.outcome === "not_completed" && result.reasonCode === "PARTIAL"
      : result.outcome === "success";
  });
