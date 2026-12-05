import { PassThrough, Readable } from "node:stream";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitAbortable, createTransferScope, StorageTransferPool, storageFailureResponse,
  storageReadPool, storageWritePool, storageTransferConfig,
} from "../_core/storage-transfer";

const sdk = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), options: [] as any[] }));
vi.mock("@aws-sdk/client-s3", () => {
  class Command { constructor(public input: any) {} }
  return {
    S3Client: class {
      private readonly sendImpl: typeof sdk.write;
      constructor(options: any) { this.sendImpl = sdk.options.length ? sdk.read : sdk.write; sdk.options.push(options); }
      send(command: any, options: any) { return this.sendImpl(command, options); }
    },
    PutObjectCommand: Command, GetObjectCommand: Command, CopyObjectCommand: Command,
    DeleteObjectCommand: Command, HeadBucketCommand: Command, HeadObjectCommand: Command,
  };
});
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: vi.fn() }));
import { storageGetStream, storagePut } from "../_core/storage";

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe("Bounded storage admission", () => {
  it("keeps a finite FIFO queue and returns busy without starting overflow work", async () => {
    const pool = new StorageTransferPool(1, 1, 1000), signal = new AbortController().signal;
    const first = await pool.acquire(signal);
    const second = pool.acquire(signal);
    await expect(pool.acquire(signal)).rejects.toMatchObject({ code: "STORAGE_BUSY" });
    expect(pool.snapshot()).toEqual({ active: 1, queued: 1 });
    first.release(); first.release();
    const next = await second;
    expect(pool.snapshot()).toEqual({ active: 1, queued: 0 });
    next.release();
    expect(pool.snapshot()).toEqual({ active: 0, queued: 0 });
  });
  it("removes a cancelled waiter so it cannot consume a later slot", async () => {
    const pool = new StorageTransferPool(1, 2, 1000), controller = new AbortController();
    const first = await pool.acquire(controller.signal);
    const pending = pool.acquire(controller.signal);
    const failed = expect(pending).rejects.toBeInstanceOf(Error);
    controller.abort(); await failed;
    expect(pool.snapshot()).toEqual({ active: 1, queued: 0 });
    first.release();
    expect(pool.snapshot()).toEqual({ active: 0, queued: 0 });
  });
  it("expires queued work and clears its timer and abort listener", async () => {
    vi.useFakeTimers();
    const pool = new StorageTransferPool(1, 1, 10), signal = new AbortController().signal;
    const first = await pool.acquire(signal);
    const failed = expect(pool.acquire(signal)).rejects.toMatchObject({ code: "STORAGE_BUSY" });
    await vi.advanceTimersByTimeAsync(11); await failed;
    expect(pool.snapshot()).toEqual({ active: 1, queued: 0 });
    first.release(); expect(vi.getTimerCount()).toBe(0);
  });
  it("propagates the original deadline or explicit cancellation reason", () => {
    const parent = new AbortController(), reason = new Error("fixture cancellation");
    const scope = createTransferScope(1000, parent.signal);
    parent.abort(reason); expect(scope.signal.reason).toBe(reason); scope.dispose();
  });
  it("settles stalled local processing and calls its cancellation hook", async () => {
    const controller = new AbortController(), cancel = vi.fn();
    const pending = awaitAbortable(controller.signal, () => new Promise<string>(() => {}), cancel);
    const failed = expect(pending).rejects.toThrow("fixture cancelled");
    controller.abort(new Error("fixture cancelled")); await failed;
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("Actual storage commands without a network", () => {
  it("uses separate fixed connection pools and one SDK retry owner", () => {
    expect(sdk.options).toHaveLength(2);
    expect(sdk.options[0].maxAttempts).toBe(2);
    expect(sdk.options[0].requestHandler.connectionTimeout).toBe(10_000);
    expect(sdk.options[0].requestHandler.throwOnRequestTimeout).toBe(true);
    expect(sdk.options[0].requestHandler.httpsAgent).not.toBe(sdk.options[1].requestHandler.httpsAgent);
    expect(sdk.options[0].requestHandler.httpsAgent.maxSockets).toBe(storageTransferConfig.writeConcurrency);
  });
  it("holds a read slot until the BODY finishes and frees it after consumption", async () => {
    const body = new PassThrough(); sdk.read.mockResolvedValueOnce({ Body: body, ContentType: "image/png" });
    const file = await storageGetStream("cmms/fixture.png");
    expect(storageReadPool.snapshot().active).toBe(1);
    body.end(Buffer.from("fixture"));
    let bytes = ""; for await (const chunk of file.stream) bytes += chunk;
    expect(bytes).toBe("fixture"); expect(storageReadPool.snapshot()).toEqual({ active: 0, queued: 0 });
  });
  it("aborts a stalled body, destroys it, and releases its slot at the deadline", async () => {
    vi.useFakeTimers();
    const body = new PassThrough(); sdk.read.mockResolvedValueOnce({ Body: body });
    await storageGetStream("cmms/fixture.png", { timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(11);
    expect(body.destroyed).toBe(true);
    expect(storageReadPool.snapshot()).toEqual({ active: 0, queued: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans a late body if cancellation happened while waiting for headers", async () => {
    const controller = new AbortController(), body = new PassThrough();
    let respond!: (value: any) => void;
    sdk.read.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    const pending = storageGetStream("cmms/fixture.png", { signal: controller.signal });
    await immediate(); controller.abort(new Error("fixture cancelled"));
    const failed = expect(pending).rejects.toThrow("fixture cancelled");
    respond({ Body: body }); await failed; await immediate();
    expect(body.destroyed).toBe(true); expect(storageReadPool.snapshot().active).toBe(0);
  });
  it("releases slots on GetObject failures and asynchronous body errors", async () => {
    sdk.read.mockRejectedValueOnce(new Error("fixture unavailable"));
    await expect(storageGetStream("cmms/fixture.png")).rejects.toThrow("fixture unavailable");
    const body = new PassThrough(); sdk.read.mockResolvedValueOnce({ Body: body });
    await storageGetStream("cmms/fixture.png"); body.destroy(new Error("fixture body failure"));
    await immediate(); expect(storageReadPool.snapshot().active).toBe(0);
  });
  it("allows upload while ALL read slots are occupied, then drains every slot", async () => {
    const bodies = Array.from({ length: storageTransferConfig.readConcurrency }, () => new PassThrough());
    bodies.forEach(body => sdk.read.mockResolvedValueOnce({ Body: body }));
    await Promise.all(bodies.map((_, i) => storageGetStream(`cmms/fixture-${i}.png`)));
    expect(storageReadPool.snapshot().active).toBe(bodies.length);
    sdk.write.mockResolvedValueOnce({});
    const file = await storagePut("cmms/fixture.png", Buffer.from("bytes"), "image/png");
    expect(file.url).toBe("/api/media?key=cmms%2Ffixture.png");
    expect(sdk.write.mock.calls[0][0].input.ACL).toBe("private");
    expect(storageWritePool.snapshot().active).toBe(0);
    bodies.forEach(body => body.destroy()); await immediate();
    expect(storageReadPool.snapshot()).toEqual({ active: 0, queued: 0 });
  });
  it("cancels PUT rather than just timing out its awaiting promise", async () => {
    vi.useFakeTimers(); let aborted = false;
    sdk.write.mockImplementationOnce((_command, { abortSignal }) => new Promise((_resolve, reject) => {
      abortSignal.addEventListener("abort", () => { aborted = true; reject(abortSignal.reason); }, { once: true });
    }));
    const failed = expect(storagePut("cmms/fixture", Buffer.from("bytes"), "image/png", { timeoutMs: 10 }))
      .rejects.toMatchObject({ code: "STORAGE_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(11); await failed;
    expect(aborted).toBe(true); expect(sdk.write).toHaveBeenCalledTimes(1);
    expect(storageWritePool.snapshot()).toEqual({ active: 0, queued: 0 });
  });
  it("drains repeated batches of 50 reads without accumulating slots or waiters", async () => {
    for (let round = 0; round < 3; round++) {
      sdk.read.mockImplementation(async () => ({ Body: Readable.from([Buffer.from("fixture")]) }));
      const received = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
        const file = await storageGetStream(`cmms/fixture-${round}-${i}.png`);
        let bytes = ""; for await (const chunk of file.stream) bytes += chunk;
        return bytes;
      }));
      expect(received).toHaveLength(50); expect(received.every(value => value === "fixture")).toBe(true);
      expect(storageReadPool.snapshot()).toEqual({ active: 0, queued: 0 });
    }
  });
  it("returns safe busy/timeout messages and does not expose a raw provider error", () => {
    expect(storageFailureResponse({ code: "STORAGE_TIMEOUT", message: "secret endpoint" })).toMatchObject({ status: 504, code: "STORAGE_TIMEOUT" });
    expect(storageFailureResponse({ code: "STORAGE_BUSY" })?.status).toBe(503);
    expect(storageFailureResponse({ name: "AccessDenied", message: "secret" })).toBeUndefined();
    expect(storageFailureResponse({ code: "ECONNRESET" })?.error).not.toContain("ECONNRESET");
  });
});
