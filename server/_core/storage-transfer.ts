import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

function setting(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value >= min && value <= max) return value;
  console.warn(`[StorageTransfer] Invalid ${name}; using ${fallback}`);
  return fallback;
}

// Per server process. Keep read/write capacity separate, and their queues finite.
export const storageTransferConfig = Object.freeze({
  queueTimeoutMs: setting("STORAGE_QUEUE_TIMEOUT_MS", 10_000, 1, 300_000),
  connectionTimeoutMs: setting("STORAGE_CONNECTION_TIMEOUT_MS", 10_000, 1, 60_000),
  readTimeoutMs: setting("STORAGE_READ_TIMEOUT_MS", 90_000, 1, 900_000),
  uploadTimeoutMs: setting("STORAGE_UPLOAD_TIMEOUT_MS", 90_000, 1, 900_000),
  videoUploadTimeoutMs: setting("STORAGE_VIDEO_UPLOAD_TIMEOUT_MS", 180_000, 1, 900_000),
  readConcurrency: setting("STORAGE_READ_CONCURRENCY", 24, 1, 64),
  writeConcurrency: setting("STORAGE_WRITE_CONCURRENCY", 8, 1, 32),
  readQueueLimit: setting("STORAGE_READ_QUEUE_LIMIT", 48, 0, 1_000),
  writeQueueLimit: setting("STORAGE_WRITE_QUEUE_LIMIT", 16, 0, 1_000),
});

export class StorageTransferError extends Error {
  constructor(public readonly code: "STORAGE_TIMEOUT" | "STORAGE_BUSY" | "STORAGE_ABORTED") {
    super(code);
    this.name = "StorageTransferError";
  }
}

export function storageFailureResponse(error: any) {
  if (error?.code === "STORAGE_TIMEOUT") return {
    status: 504, code: "STORAGE_TIMEOUT", error: "انتهت مهلة نقل الملف. يرجى إعادة المحاولة.",
  };
  if (error?.code === "STORAGE_BUSY") return {
    status: 503, code: "STORAGE_BUSY", error: "خدمة الملفات مشغولة حاليًا. يرجى إعادة المحاولة بعد لحظات.",
  };
  if (error?.code === "STORAGE_ABORTED") return {
    status: 499, code: "STORAGE_ABORTED", error: "أُلغي نقل الملف.",
  };
  if (error?.name === "TimeoutError" || ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(error?.code)
    || [429, 500, 502, 503, 504].includes(error?.$metadata?.httpStatusCode)) return {
    status: 503, code: "STORAGE_UNAVAILABLE", error: "تعذّر الاتصال بخدمة الملفات. يرجى إعادة المحاولة بعد لحظات.",
  };
  return undefined;
}

export function createTransferScope(timeoutMs: number, parent?: AbortSignal) {
  const controller = new AbortController();
  const abort = (reason: unknown = new StorageTransferError("STORAGE_ABORTED")) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const onParentAbort = () => abort(parent?.reason ?? new StorageTransferError("STORAGE_ABORTED"));
  const timer = setTimeout(() => abort(new StorageTransferError("STORAGE_TIMEOUT")), timeoutMs);
  timer.unref?.();
  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener("abort", onParentAbort, { once: true });
  return {
    signal: controller.signal,
    abort,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

export function createResponseTransfer(res: ServerResponse, timeoutMs: number) {
  const scope = createTransferScope(timeoutMs);
  // req.close also fires for a normally received GET. Only premature RESPONSE
  // closure means its consumer is gone.
  const onClose = () => { if (!res.writableFinished) scope.abort(); };
  res.once("close", onClose);
  if (res.destroyed) onClose();
  return {
    ...scope,
    dispose() { res.removeListener("close", onClose); scope.dispose(); },
  };
}

/** Reject the HTTP wait promptly AND cancel the underlying local processor.
 * Its own native processing timeout remains a second bound on native work. */
export function awaitAbortable<T>(signal: AbortSignal, start: () => Promise<T>, cancel: () => void): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value as T);
    };
    const onAbort = () => {
      try { cancel(); } catch { /* Cancellation must still settle the HTTP wait. */ }
      finish(signal.reason ?? new StorageTransferError("STORAGE_ABORTED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try { start().then(value => finish(undefined, value), error => finish(error)); }
    catch (error) { finish(error); }
  });
}

type Lease = { release(): void; waitMs: number };
type Waiter = { grant(): void };

export class StorageTransferPool {
  private active = 0;
  private readonly waiting: Waiter[] = [];
  constructor(private readonly capacity: number, private readonly queueLimit: number, private readonly queueTimeoutMs: number) {}

  snapshot() { return { active: this.active, queued: this.waiting.length }; }

  async acquire(signal: AbortSignal): Promise<Lease> {
    signal.throwIfAborted();
    const started = Date.now();
    const lease = (): Lease => {
      this.active++;
      let released = false;
      return {
        waitMs: Date.now() - started,
        release: () => {
          if (released) return;
          released = true;
          this.active--;
          this.waiting.shift()?.grant();
        },
      };
    };
    if (this.active < this.capacity) return lease();
    if (this.waiting.length >= this.queueLimit) throw new StorageTransferError("STORAGE_BUSY");
    return new Promise<Lease>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        cleanup();
        reject(error);
      };
      const onAbort = () => fail(signal.reason ?? new StorageTransferError("STORAGE_ABORTED"));
      const waiter: Waiter = { grant: () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(lease());
      } };
      const timer = setTimeout(() => fail(new StorageTransferError("STORAGE_BUSY")), this.queueTimeoutMs);
      timer.unref?.();
      this.waiting.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }
}

export const storageReadPool = new StorageTransferPool(storageTransferConfig.readConcurrency, storageTransferConfig.readQueueLimit, storageTransferConfig.queueTimeoutMs);
export const storageWritePool = new StorageTransferPool(storageTransferConfig.writeConcurrency, storageTransferConfig.writeQueueLimit, storageTransferConfig.queueTimeoutMs);

// No key, URL, credentials, document contents or identity in transport diagnostics.
export function storageTransferLog(operation: "read" | "write", started: number, waitMs: number, outcome: string, pool: StorageTransferPool) {
  const durationMs = Date.now() - started;
  if (outcome === "success" && durationMs < 1_000) return;
  console.info("[StorageTransfer]", JSON.stringify({ id: randomUUID(), operation, outcome, waitMs, durationMs, ...pool.snapshot() }));
}
