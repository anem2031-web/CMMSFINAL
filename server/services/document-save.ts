import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { isDocumentSave, reservationExhausted, reservationRepeated } from "../../shared/document-save.ts";

type Writer = { execute(query: SQL): Promise<unknown> };
type Request = { actorId: number; action: string; key: string; claimedBy?: Writer };
const requests = new AsyncLocalStorage<Request>();
const reservationFailures = new WeakMap<object, Writer>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function withSaveRequest<T>(actorId: number, action: string, header: unknown, index: number, run: () => T): T {
  if (!isDocumentSave(action) || !header) return run(); // previous clients
  const key = typeof header === "string" ? header.split(",")[index] : undefined;
  if (!key || !uuid.test(key) || !Number.isSafeInteger(actorId) || actorId < 1)
    throw new TRPCError({ code: "BAD_REQUEST", message: "مفتاح محاولة الحفظ غير صالح." });
  return requests.run({ actorId, action, key }, run);
}

type DriverError = { code?: string; errno?: number; cause?: unknown; fatal?: boolean };
function driverError(error: unknown) {
  let e = error as DriverError | undefined;
  for (let depth = 0; depth < 5 && e?.cause && !e.fatal; depth++) e = e.cause as DriverError;
  return e;
}
export function transientNumberConflict(error: unknown) {
  const e = driverError(error);
  return !!e && !e.fatal && (e.code === "ER_LOCK_DEADLOCK" || e.code === "ER_LOCK_WAIT_TIMEOUT" ||
    e.errno === 1213 || e.errno === 1205 || e.errno === 9007);
}

// Claim once for the first number of this RPC, including multi-item receipts.
// A replay must never return another actor's document or skip the ordinary guards.
async function claim(tx: Writer, number: string, request: Request) {
  try {
    const [result] = await tx.execute(sql`INSERT INTO document_save_requests
      (actorId,requestKey,actionCode,documentNumber)
      VALUES (${request.actorId},${request.key},${request.action},${number})`) as [{ affectedRows: number; warningStatus?: number }];
    if (result?.affectedRows !== 1 || result.warningStatus) throw new Error("تعذّر تثبيت مفتاح حفظ المستند.");
  } catch (error) {
    const e = driverError(error);
    if (e?.errno === 1062 || e?.code === "ER_DUP_ENTRY")
      throw new TRPCError({ code: "CONFLICT", message: reservationRepeated });
    throw error;
  }
}

// No retry on an already aborted connection. Mark only a failed reservation,
// never a later business write, notification, COMMIT or uncertain response.
export async function reserveOnce(tx: Writer, allocate: () => Promise<string>) {
  const request = requests.getStore();
  try {
    const number = await allocate();
    if (request && !request.claimedBy) {
      request.claimedBy = tx;
      try { await claim(tx, number, request); }
      catch (error) { request.claimedBy = undefined; throw error; }
    }
    return number;
  } catch (error) {
    if (error && typeof error === "object" && transientNumberConflict(error)) reservationFailures.set(error, tx);
    throw error;
  }
}

export const waitForNumberRetry = (attempt: number) =>
  new Promise<void>(resolve => setTimeout(resolve, 1000 * attempt));

// Drizzle rethrows the callback error only after ROLLBACK has succeeded.
// A failed rollback replaces that error and must never cause an automatic replay.
export async function runDocumentTransaction<Tx extends Writer, T>(
  transact: (work: (tx: Tx) => Promise<T>) => Promise<T>,
  work: (tx: Tx) => Promise<T>,
) {
  const request = requests.getStore();
  for (let attempt = 1; ; attempt++) {
    let failure: unknown;
    let owner: Tx | undefined;
    try {
      return await transact(async tx => {
        owner = tx;
        try { return await work(tx); }
        catch (error) {
          if (error && typeof error === "object" && reservationFailures.get(error) === tx) {
            reservationFailures.delete(error);
            failure = error;
          }
          throw error;
        }
      });
    } catch (error) {
      if (!failure || error !== failure) throw error;
      if (request?.claimedBy && request.claimedBy !== owner) throw error;
      if (request) request.claimedBy = undefined;
      if (attempt >= 3) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: reservationExhausted });
      await waitForNumberRetry(attempt);
    }
  }
}
