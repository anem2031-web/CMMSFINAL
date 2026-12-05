import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { loadMediaHandler, mediaRequest, MediaResponse } from "./helpers/storage-media-fixture";
import { storageTransferConfig } from "../_core/storage-transfer";

const key = "cmms/uploads/u-3/lifecycle.webp";
const user = { id: 3, role: "warehouse", isActive: 1 };
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(storage: ReturnType<typeof vi.fn>, overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  const auth = vi.fn(async () => { order.push("authenticate"); return user; });
  const access = vi.fn(async () => { order.push("authorize"); return key; });
  const handler = loadMediaHandler({
    sdk: { authenticateRequest: auth }, assertMediaAccess: access,
    storageGetStream: storage,
    isSessionAuthenticationError: (error: Error) => error.message === "fixture logged out",
    ...overrides,
  });
  return { handler, auth, access, order, req: mediaRequest({ key }), res: new MediaResponse() };
}

describe("Actual media callback transfer lifecycle without HTTP/S3/DB", () => {
  it.each([
    ["logged out", new Error("fixture logged out"), 401],
    ["forbidden parent", Object.assign(new Error("fixture forbidden"), { code: "FORBIDDEN" }), 403],
    ["authorization dependency failure", Object.assign(new Error("fixture outage"), { code: "INTERNAL_SERVER_ERROR" }), 503],
  ])("fails closed for %s without opening storage", async (_name, failure, status) => {
    const storage = vi.fn();
    const test = fixture(storage);
    if (status === 401) test.auth.mockRejectedValueOnce(failure);
    else test.access.mockRejectedValueOnce(failure);
    await test.handler(test.req, test.res);
    expect(test.res.statusCode).toBe(status);
    expect(storage).not.toHaveBeenCalled();
    expect(test.res.headers["Cache-Control"]).toContain("private, no-store");
  });

  it("authenticates and authorizes before opening a private image; a normal request close does not cancel GET", async () => {
    const entered = deferred<AbortSignal>();
    const headers = deferred<{ stream: Readable; contentType: string }>();
    let test: ReturnType<typeof fixture>;
    const storage = vi.fn(async (_key: string, options: { signal: AbortSignal }) => {
      test.order.push("storage");
      entered.resolve(options.signal);
      return headers.promise;
    });
    test = fixture(storage);
    const done = test.handler(test.req, test.res);
    const signal = await entered.promise;
    test.req.emit("close"); // IncomingMessage completion, not a premature response close.
    await nextTurn();
    expect(signal.aborted).toBe(false);
    headers.resolve({ stream: Readable.from([Buffer.from("complete private image")]), contentType: "image/webp" });
    await done;
    expect(test.order).toEqual(["authenticate", "authorize", "storage"]);
    expect(test.res.body).toBe("complete private image");
    expect(test.res.writableFinished).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(test.res.headers["Cache-Control"]).toContain("private, no-store");
    expect(test.res.headers.Vary).toBe("Cookie");
  });

  it("retains private authenticated downloads with an Arabic attachment filename", async () => {
    const storage = vi.fn(async () => ({ stream: Readable.from([Buffer.from("download bytes")]), contentType: "application/pdf" }));
    const test = fixture(storage);
    test.req.query = { key, download: "1", filename: "سند استلام.pdf" };
    await test.handler(test.req, test.res);
    expect(test.res.body).toBe("download bytes");
    expect(test.res.headers["Content-Disposition"]).toContain("attachment;");
    expect(test.res.headers["Content-Disposition"]).toContain(`filename*=UTF-8''${encodeURIComponent("سند استلام.pdf")}`);
    expect(test.access).toHaveBeenCalledWith(user, key);
    expect(test.res.headers["Cache-Control"]).toContain("private, no-store");
  });

  it("aborts storage while waiting for response headers when the client disconnects", async () => {
    const entered = deferred<AbortSignal>();
    const storage = vi.fn((_key: string, options: { signal: AbortSignal }) => new Promise((_, reject) => {
      entered.resolve(options.signal);
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    }));
    const test = fixture(storage);
    const done = test.handler(test.req, test.res);
    const signal = await entered.promise;
    test.res.destroy();
    await done;
    expect(signal.aborted).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(0);
    expect(test.res.writableFinished).toBe(false);
  });

  it("destroys a body returned late after a client has already disconnected", async () => {
    const entered = deferred<AbortSignal>();
    const headers = deferred<{ stream: PassThrough; contentType: string }>();
    const storage = vi.fn(async (_key: string, options: { signal: AbortSignal }) => {
      entered.resolve(options.signal);
      return headers.promise; // Deliberately model an upstream that returns after cancellation.
    });
    const test = fixture(storage);
    const done = test.handler(test.req, test.res);
    const signal = await entered.promise;
    test.res.destroy();
    await nextTurn();
    expect(signal.aborted).toBe(true);
    const body = new PassThrough();
    headers.resolve({ stream: body, contentType: "image/webp" });
    await done;
    expect(body.destroyed).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(0);
  });

  it("cancels and destroys an in-flight body after response disconnect", async () => {
    const body = new PassThrough();
    let signal!: AbortSignal;
    const storage = vi.fn(async (_key: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return { stream: body, contentType: "image/webp" };
    });
    const test = fixture(storage);
    const firstChunk = once(test.res, "fixture-chunk");
    const done = test.handler(test.req, test.res);
    body.write("first bytes");
    await firstChunk;
    test.res.destroy();
    await done;
    expect(signal.aborted).toBe(true);
    expect(body.destroyed).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(0);
  });

  it("handles an asynchronous source error after headers without appending an error JSON response", async () => {
    const body = new PassThrough();
    const test = fixture(vi.fn(async () => ({ stream: body, contentType: "image/webp" })));
    const firstChunk = once(test.res, "fixture-chunk");
    const done = test.handler(test.req, test.res);
    body.write("image prefix");
    await firstChunk;
    body.destroy(new Error("fixture source failed after headers"));
    await done;
    expect(test.res.headersSent).toBe(true);
    expect(test.res.destroyed).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(0);
    expect(body.destroyed).toBe(true);
  });

  it("cleans an opened body if preparing response headers throws before the pipeline starts", async () => {
    const body = new PassThrough();
    const storage = vi.fn(async () => ({ stream: body, contentType: "image/webp" }));
    const test = fixture(storage);
    const setHeader = test.res.setHeader.bind(test.res);
    vi.spyOn(test.res, "setHeader").mockImplementation((name, value) => {
      if (name === "Content-Type") throw new Error("fixture invalid response header");
      return setHeader(name, value);
    });
    await test.handler(test.req, test.res);
    expect(storage).toHaveBeenCalledOnce();
    expect(body.destroyed).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(1);
  });

  it("bounds a stalled body with the same transfer deadline and cleans the stream", async () => {
    const body = new PassThrough();
    let signal!: AbortSignal;
    const storage = vi.fn(async (_key: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return { stream: body, contentType: "image/webp" };
    });
    const test = fixture(storage, { storageTransferConfig: { ...storageTransferConfig, readTimeoutMs: 40 } });
    await test.handler(test.req, test.res);
    expect(signal.aborted).toBe(true);
    expect(body.destroyed).toBe(true);
    expect(test.res.destroyed).toBe(true);
    expect(test.res.jsonBodies).toHaveLength(0);
  });
});
