import { field, id } from "./fields";

export function documentAction(path: string) {
  return (
    path === "operationalIssues.issue" ||
    path === "operationalIssues.issuePrepared" ||
    path === "operationalIssues.returnMaterial" ||
    path === "invoiceDraft.createDraft"
  );
}

function documentNumber(value: unknown, pattern: RegExp) {
  return typeof value === "string" && value.length <= 120 && pattern.test(value)
    ? value
    : undefined;
}

// Project one terminal result onto one event. An array is not a license to
// associate the whole order with its first receipt or delivery.
export function documentDetails(
  path: string,
  entityId: number | undefined,
  data: unknown,
  sourceDeliveryId: number | undefined
) {
  const incomplete = (reasonCode = "INCOMPLETE") => ({
    outcome: "not_completed" as const,
    reasonCode,
    entityId,
  });
  const complete = (referenceNumber?: string) => ({
    outcome: "success" as const,
    entityId,
    referenceNumber,
  });
  if (!entityId) return incomplete();
  if (path === "operationalIssues.returnMaterial") {
    const reference = documentNumber(
      field(data, "returnNumber"),
      /^RTN-(?:\d{4}-\d+|\d{2}-\d{3,10})$/
    );
    return reference &&
      id(field(data, "returnId")) &&
      field(data, "returnType") === "recipient_to_warehouse" &&
      sourceDeliveryId &&
      field(data, "sourceDeliveryDocumentId") === sourceDeliveryId
      ? complete(reference)
      : incomplete();
  }
  const invoice = path === "invoiceDraft.createDraft";
  const documents = field(data, invoice ? "drafts" : "documents");
  const single =
    path === "operationalIssues.issue" &&
    !!data &&
    typeof data === "object" &&
    !Object.hasOwn(data, "documents");
  const rows = single ? [data] : documents;
  if (!Array.isArray(rows) || !rows.length) return incomplete();
  const orderId = field(data, "orderId");
  if (!invoice && (!single || orderId !== undefined) && orderId !== entityId)
    return incomplete();
  const ids = new Set<number>();
  const references = new Set<string>();
  let reference: string | undefined;
  for (let index = 0; index < rows.length; index++) {
    const row = field(rows, String(index));
    if (invoice) {
      const status = field(row, "status");
      if (status === "duplicate") continue;
      if (status !== "created") return incomplete();
    } else {
      const source = field(row, "executionSource");
      const executionId = field(row, "executionId");
      if (
        (source != null && source !== "operational") ||
        (executionId != null && executionId !== entityId)
      )
        return incomplete();
    }
    const documentId = id(
      field(row, invoice ? "receiptId" : "deliveryDocumentId")
    );
    reference = invoice
      ? documentNumber(field(row, "receiptNumber"), /^RCV-(?:\d{4}-\d+|\d{2}-\d{3,10})$/)
      : documentNumber(field(row, "deliveryNumber"), /^DLV-(?:\d{4}-\d+|\d{2}-\d{3,10})$/);
    if (
      !documentId ||
      !reference ||
      ids.has(documentId) ||
      references.has(reference)
    )
      return incomplete();
    ids.add(documentId);
    references.add(reference);
  }
  if (!ids.size) return incomplete("NO_NEW_DRAFT");
  if (ids.size !== rows.length) return incomplete("PARTIAL");
  return complete(rows.length === 1 ? reference : undefined);
}
