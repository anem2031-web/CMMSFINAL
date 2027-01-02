import { z } from "zod";
import { field, id } from "./fields";
import { pscmEvidence } from "./pscm-result";

const pricingStatus = "draft_price_acknowledged";
const issueStatus = "delivery_acknowledged";
const draftReference = z
  .string()
  .max(50)
  .regex(/^MR-\d+(?:-\d+){0,2}$/);
const deliveryReference = z
  .string()
  .max(120)
  .regex(/^DLV-(?:\d{4}-\d{4,}|\d{2}-\d{3,10})$/);
export const pscmRules = {
  "pscmDraftPricing.price": {
    entityType: "pscm_draft_pricing",
    status: pricingStatus,
    reference: draftReference,
    after: z.strictObject({
      status: z.literal(pricingStatus),
      revision: z.number().int().positive().safe().optional(),
      replayed: z.boolean().optional(),
    }),
  },
  "pscmFulfillment.issue": {
    entityType: "purchase_order_item",
    status: issueStatus,
    reference: deliveryReference,
    after: z.strictObject({
      status: z.literal(issueStatus),
      replayed: z.boolean().optional(),
    }),
  },
};
export function pscmRule(path: string) {
  return Object.hasOwn(pscmRules, path)
    ? pscmRules[path as keyof typeof pscmRules]
    : undefined;
}

export function pscmDetails(
  path: string,
  entityId: number | undefined,
  data: unknown
) {
  const incomplete = {
    outcome: "not_completed" as const,
    reasonCode: "INCOMPLETE",
  };
  if (!entityId) return incomplete;
  // A successful reply alone does not distinguish retries. Only a server-side
  // marker may identify a replay. Ignore any claim in the public payload.
  const evidence = pscmEvidence(data);
  const replayed = evidence?.replayed;
  if (path === "pscmDraftPricing.price" && field(data, "saved") === true) {
    return {
      outcome: "success" as const,
      entityId,
      referenceNumber: draftReference.safeParse(evidence?.draftNumber).data,
      after: {
        status: pricingStatus,
        revision: id(evidence?.revision),
        replayed,
      },
    };
  }
  if (path === "pscmFulfillment.issue") {
    const ref = deliveryReference.safeParse(field(data, "deliveryNumber"));
    if (ref.success)
      return {
        outcome: "success" as const,
        entityId,
        referenceNumber: ref.data,
        after: { status: issueStatus, replayed },
      };
  }
  return incomplete;
}
