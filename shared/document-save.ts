export const saveKeyHeader = "x-document-save-keys";
export const reservationExhausted = "تعذّر حجز رقم المستند بعد 3 محاولات. لم يتم الحفظ. أعد المحاولة.";
export const reservationRepeated = "سبق حجز رقم لهذه العملية. تحقّق من السجل قبل إنشاء مستند جديد.";

// Only interactive document writers. Background jobs and callers with their own
// idempotency protocols retain their existing identity and authorization.
const paths = new Set([
  "purchaseOrders.create", "purchaseOrders.saveDraft", "purchaseOrders.submitDraft", "purchaseOrders.issueLegacyTicketMaterial",
  "purchasePackages.create", "delegatePricingBundles.add", "tickets.create", "tickets.createTicket",
  "externalMaintenance.prepareByWarehouse", "externalMaintenance.receiveByWarehouse",
  "externalMaintenance.handoverByWarehouse", "externalMaintenance.decideDelegateReceipt",
  "preventive.createIssueTicket", "warehouseIssueBatches.create", "warehouseReceipts.receiveFromPurchase",
  "warehouseReceiptsV2.receiveFromPurchaseV2", "warehouseReceiptsV2.receiveStandaloneV2",
  "invoiceDraft.createDraft", "invoiceDraft.approveDraft", "invoiceDraft.analyzeAndSave",
  "inventoryCount.createOperation", "inventoryCount.applySettlement", "inventoryCount.completeOperation",
  "inventoryCount.saveSettlementDraft", "inventoryCount.approveSettlementDraft", "inventoryCount.openingBalanceImportCommit",
  "warehouseReturns.create", "warehouseReturns.createRecipientReturn", "disposal.create", "transfers.createBatch",
  "inventory.deliverToRequester", "warehouse.confirmDeliveryToRequester", "deliveryDocuments.generate",
  "operationalIssues.create", "operationalIssues.createPrepared", "operationalIssues.addToPurchaseDraft",
  "operationalIssues.issue", "operationalIssues.issuePrepared", "operationalIssues.returnMaterial",
  "supplierReturns.create", "purchaseSpecifications.decide", "warehouse.confirmDeliveryToWarehouse",
  "ticketTeamExecution.provide", "ticketTeamExecution.transferFromForm", "ticketTeamExecution.purchaseReceipt",
  "improvementIdeas.create", "construction.projects.create", "ticketTeamExecution.issue", "ticketTeamExecution.returnMaterial",
  "pmv2.warehouse.issueReadyRequirement", "pmv2.warehouse.confirmPendingReturn",
  "pmv2.technician.receiveReadyMaterial", "pmv2.technician.submitAndReceiveMaterialNeed",
]);
export function isDocumentSave(path: string) { return paths.has(path); }
