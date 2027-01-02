import { z } from "zod";
import { field, id } from "./fields";

const positive = z.number().int().positive().safe();
const decision = z.enum(["approved", "postponed", "cancelled"]);
export const improvementReference = z
  .string()
  .max(120)
  .regex(/^IMP-(?:\d{4}-\d{5,}|\d{2}-\d{3,10})$/);
function rule<T extends z.ZodRawShape>(status: string, fields: T) {
  return {
    status,
    after: z.strictObject({ status: z.literal(status), ...fields }),
  };
}

// Except for create, these RPCs finish with void, not a count of changed rows.
export const improvementRules = {
  "improvementIdeas.create": rule("created", {}),
  "improvementIdeas.classify": rule("classification_accepted", {}),
  "improvementIdeas.saveCostStudy": rule("cost_study_accepted", {}),
  "improvementIdeas.savePlan": rule("plan_accepted", {}),
  "improvementIdeas.decide": rule("decision_accepted", { decision }),
  "improvementIdeas.linkToTicket": rule("ticket_link_accepted", {
    ticketId: positive,
  }),
  "improvementIdeas.linkToPurchaseOrder": rule("purchase_link_accepted", {
    purchaseOrderId: positive,
  }),
  "improvementIdeas.complete": rule("completion_accepted", {}),
  "improvementIdeas.delete": rule("delete_accepted", {}),
};
export function improvementRule(path: string) {
  return Object.hasOwn(improvementRules, path)
    ? improvementRules[path as keyof typeof improvementRules]
    : undefined;
}

type Meta = {
  decision?: z.infer<typeof decision>;
  ticketId?: number;
  purchaseOrderId?: number;
};
export function improvementInput(path: string, input: unknown): Meta {
  switch (path) {
    case "improvementIdeas.decide":
      return { decision: decision.safeParse(field(input, "decision")).data };
    case "improvementIdeas.linkToTicket":
      return { ticketId: id(field(input, "ticketId")) };
    case "improvementIdeas.linkToPurchaseOrder":
      return { purchaseOrderId: id(field(input, "purchaseOrderId")) };
    default:
      return {};
  }
}

export function improvementDetails(
  path: string,
  target: number | undefined,
  meta: Meta,
  data: unknown
) {
  const incomplete = {
    outcome: "not_completed" as const,
    reasonCode: "INCOMPLETE",
  };
  const action = improvementRule(path);
  if (!target || !action) return incomplete;
  const after = action.after.safeParse({ status: action.status, ...meta });
  if (!after.success) return incomplete;
  const done = {
    outcome: "success" as const,
    entityId: target,
    after: after.data,
  };
  if (path === "improvementIdeas.create") {
    const ref = improvementReference.safeParse(field(data, "requestNumber"));
    return ref.success && field(data, "id") === target
      ? { ...done, referenceNumber: ref.data }
      : incomplete;
  }
  return data === undefined ? done : incomplete;
}
