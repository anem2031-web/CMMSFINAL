import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import * as transfers from "../_core/storage-transfer";
import { mediaRequest, MediaResponse } from "./helpers/storage-media-fixture";

// Extract only the registered upload handler. Importing index.ts would start
// application/bootstrap dependencies and is intentionally forbidden here.
const source = ts.createSourceFile("index.ts", readFileSync("server/_core/index.ts", "utf8"), ts.ScriptTarget.Latest, true);
let callback = "";
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === "app.post"
    && (node.arguments[0] as ts.StringLiteral)?.text === "/api/upload") {
    if (node.arguments[1]?.getText(source) !== "requireAuthMiddleware"
      || node.arguments[2]?.getText(source) !== "uploadSingleFile") {
      throw new Error("The authenticated multipart upload middleware must remain registered");
    }
    callback = node.arguments[node.arguments.length - 1].getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!callback) throw new Error("The registered /api/upload callback was not found");
const callbackJs = ts.transpileModule(`(${callback})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const original = Buffer.from("original input bytes");
const transformed = Buffer.from("normalized webp bytes");
const photo = { originalname: "photo.png", mimetype: "image/png", size: original.length, buffer: original };
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function fixture(options: {
  file?: typeof photo | null;
  toBuffer?: () => Promise<Buffer>;
  storagePut?: (...args: any[]) => Promise<unknown>;
  timeoutMs?: number;
} = {}) {
  const image = {
    timeout: vi.fn().mockReturnThis(), rotate: vi.fn().mockReturnThis(),
    resize: vi.fn().mockReturnThis(), webp: vi.fn().mockReturnThis(),
    toBuffer: vi.fn(options.toBuffer ?? (async () => transformed)), destroy: vi.fn(),
  };
  const sharp = vi.fn(() => image);
  const storage = vi.fn(options.storagePut ?? (async () => ({})));
  const video = vi.fn(async () => Buffer.from("compatible mp4 bytes"));
  const handler = vm.runInNewContext(callbackJs, {
    ...transfers, AbortController, Buffer, encodeURIComponent,
    sharp, storagePut: storage, transcodeVideoToCompatibleMp4: video, nanoid: () => "fixture-key",
    storageTransferConfig: { ...transfers.storageTransferConfig,
      uploadTimeoutMs: options.timeoutMs ?? 1_000, videoUploadTimeoutMs: 2_000 },
    console: { error: () => {}, warn: () => {} },
  }) as (req: any, res: MediaResponse) => Promise<void>;
  const req = Object.assign(mediaRequest({}), {
    authenticatedUser: { id: 3 }, file: options.file === null ? undefined : options.file ?? photo,
  });
  return { handler, req, res: new MediaResponse(), image, sharp, storage, video };
}

describe("Actual authenticated upload callback without native processors/S3/DB", () => {
  it("stores transformed image bytes and returns its authenticated media URL only after storage completes", async () => {
    const test = fixture();
    await test.handler(test.req, test.res);
    expect(test.storage).toHaveBeenCalledOnce();
    const [key, bytes, mime, options] = test.storage.mock.calls[0];
    expect(key).toMatch(/^cmms\/uploads\/u-3\/\d+-fixture-key\.webp$/);
    expect(bytes).toEqual(transformed);
    expect(mime).toBe("image/webp");
    expect(options).toMatchObject({ signal: expect.any(AbortSignal), timeoutMs: 1_000 });
    expect(options.signal.aborted).toBe(false);
    expect(test.res.statusCode).toBe(200);
    expect(test.res.jsonBodies).toEqual([{ fileKey: key, url: `/api/media?key=${encodeURIComponent(key)}` }]);
  });

  it("returns 504 and destroys a hung image processor without PUT, including after late completion", async () => {
    const processing = deferred<Buffer>();
    const test = fixture({ toBuffer: () => processing.promise, timeoutMs: 35 });
    await test.handler(test.req, test.res);
    expect(test.res.statusCode).toBe(504);
    expect(test.res.jsonBodies).toEqual([expect.objectContaining({ code: "STORAGE_TIMEOUT" })]);
    expect(test.image.destroy).toHaveBeenCalledOnce();
    expect(test.storage).not.toHaveBeenCalled();
    processing.resolve(transformed);
    await nextTurn();
    expect(test.storage).not.toHaveBeenCalled();
    expect(test.res.jsonBodies).toHaveLength(1);
  });

  it("cancels an active PUT when its response consumer disconnects and sends no error response", async () => {
    const entered = deferred<AbortSignal>();
    const test = fixture({ storagePut: (_key, _bytes, _mime, options) => new Promise((_, reject) => {
      entered.resolve(options.signal);
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    }) });
    const done = test.handler(test.req, test.res);
    const signal = await entered.promise;
    test.res.destroy();
    await done;
    expect(signal.aborted).toBe(true);
    expect(test.storage).toHaveBeenCalledOnce();
    expect(test.res.jsonBodies).toHaveLength(0);
  });

  it("rejects a missing multipart file before processing or writing", async () => {
    const test = fixture({ file: null });
    await test.handler(test.req, test.res);
    expect(test.res.statusCode).toBe(400);
    expect(test.sharp).not.toHaveBeenCalled();
    expect(test.storage).not.toHaveBeenCalled();
  });

  it("rejects an empty multipart file before processing or writing", async () => {
    const test = fixture({ file: { ...photo, size: 0, buffer: Buffer.alloc(0) } });
    await test.handler(test.req, test.res);
    expect(test.res.statusCode).toBe(400);
    expect(test.sharp).not.toHaveBeenCalled();
    expect(test.storage).not.toHaveBeenCalled();
  });

  it("maps a permanent storage failure to a safe error without an outer retry or provider diagnostics", async () => {
    const failure = Object.assign(new Error("fixture provider secret diagnostic"), {
      name: "AccessDenied", $metadata: { httpStatusCode: 403 },
    });
    const test = fixture({ storagePut: async () => { throw failure; } });
    await test.handler(test.req, test.res);
    expect(test.storage).toHaveBeenCalledOnce();
    expect(test.res.statusCode).toBe(500);
    expect(test.res.jsonBodies).toEqual([expect.objectContaining({ code: "UPLOAD_FAILED" })]);
    expect(test.res.body).not.toContain(failure.message);
  });

  it("maps a transient storage failure to 503 without adding a second retry layer", async () => {
    const test = fixture({ storagePut: async () => { throw Object.assign(new Error("fixture reset"), { code: "ECONNRESET" }); } });
    await test.handler(test.req, test.res);
    expect(test.storage).toHaveBeenCalledOnce();
    expect(test.res.statusCode).toBe(503);
    expect(test.res.jsonBodies).toEqual([expect.objectContaining({ code: "STORAGE_UNAVAILABLE" })]);
  });

  it("passes the cancellation signal to the video processor and stores its compatible output", async () => {
    const test = fixture({ file: { ...photo, originalname: "clip.webm", mimetype: "video/webm" } });
    await test.handler(test.req, test.res);
    expect(test.sharp).not.toHaveBeenCalled();
    expect(test.video).toHaveBeenCalledWith(original, { signal: expect.any(AbortSignal) });
    const [key, bytes, mime, options] = test.storage.mock.calls[0];
    expect(key).toMatch(/\.mp4$/);
    expect(bytes).toEqual(Buffer.from("compatible mp4 bytes"));
    expect(mime).toBe("video/mp4");
    expect(options.timeoutMs).toBe(2_000);
    expect(test.res.statusCode).toBe(200);
  });
});
