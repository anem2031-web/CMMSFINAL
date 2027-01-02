import type { SQL } from "drizzle-orm";
import { allocateDocumentNumber } from "./document-numbering";

// Retain the submission timestamp and the purchase transaction.
export function getNextPONumber(tx: { execute(query: SQL): Promise<unknown> }, submittedAt: Date) {
  return allocateDocumentNumber(tx, "PR", submittedAt);
}
