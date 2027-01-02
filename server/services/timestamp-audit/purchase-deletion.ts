// Keep a verified reference only for the lifetime of the successful reply.
// Never add a field to the response, trust client metadata, or re-read a deleted row.
type Evidence = { actorId: number; orderId: number; number: string };
const references = new WeakMap<object, Evidence>();

export function deletedOrderReply(actorId: number, orderId: number, order: { id: number; poNumber: string }) {
  const reply = { success: true };
  if (process.env.TIMESTAMP_AUDIT_ENABLED === "true" && order.id === orderId &&
      Number.isSafeInteger(orderId) && orderId > 0 && typeof order.poNumber === "string" &&
      order.poNumber.length <= 120 && /^PR-(?:\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)*|\d{2}-\d{3,10})$/.test(order.poNumber)) {
    references.set(reply, { actorId, orderId, number: order.poNumber });
  }
  return reply;
}

export function deletedOrderNumber(reply: unknown, actorId: number, orderId?: number) {
  if (!reply || typeof reply !== "object") return;
  const info = references.get(reply);
  if (info?.actorId !== actorId || (orderId !== undefined && info.orderId !== orderId)) return;
  return info.number;
}
