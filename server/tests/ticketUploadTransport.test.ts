import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TicketFileUploadError, TicketFileUploadQueue, ticketUploadErrorText, ticketUploadText,
  TICKET_IMAGE_UPLOAD_TIMEOUT_MS, TICKET_VIDEO_UPLOAD_TIMEOUT_MS, uploadTicketFile,
} from "../../client/src/lib/ticket-file-upload";

class FakeXhr {
  upload = { onprogress: null as ((event: any) => void) | null, onload: null as (() => void) | null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  responseText = "";
  timeout = 0;
  method = "";
  url = "";
  body?: FormData;
  aborted = false;
  open(method: string, url: string) { this.method = method; this.url = url; }
  send(body: FormData) { this.body = body; }
  abort() { this.aborted = true; this.onabort?.(); }
  progress(loaded: number, total: number) { this.upload.onprogress?.({ lengthComputable: true, loaded, total }); }
  respond(status = 200, body: unknown = { url: "/api/media?key=saved.jpg", fileKey: "saved.jpg" }) {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.onload?.();
  }
}
const file = (type = "image/png") => new File(["file contents"], type.startsWith("video/") ? "clip.mp4" : "photo.png", { type });
const callbacks = () => ({ onStart: vi.fn(), onProgress: vi.fn(), onSuccess: vi.fn(), onError: vi.fn() });
let requests: FakeXhr[];
const createXhr = () => {
  const xhr = new FakeXhr();
  requests.push(xhr);
  return xhr as unknown as XMLHttpRequest;
};
beforeEach(() => { requests = []; vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const drain = () => vi.advanceTimersByTimeAsync(0);

describe("ticket file transport", () => {
  it("keeps a completed send at the processing stage until a valid saved URL arrives", async () => {
    const onProgress = vi.fn();
    const promise = uploadTicketFile(file(), { createXhr, onProgress });
    const xhr = requests[0];
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/upload");
    expect(xhr.body?.get("file")).toBeInstanceOf(File);
    expect(xhr.timeout).toBe(TICKET_IMAGE_UPLOAD_TIMEOUT_MS);
    xhr.progress(99, 100);
    expect(onProgress).toHaveBeenLastCalledWith(89);
    xhr.progress(100, 100);
    expect(onProgress).toHaveBeenLastCalledWith(90);
    let complete = false;
    void promise.then(() => { complete = true; });
    await drain();
    expect(complete).toBe(false);
    xhr.respond();
    await expect(promise).resolves.toEqual({ url: "/api/media?key=saved.jpg", fileKey: "saved.jpg" });
    expect(xhr.onload).toBeNull();
    expect(xhr.upload.onprogress).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("announces processing even when the browser cannot measure the upload length", async () => {
    const onProgress = vi.fn();
    const promise = uploadTicketFile(file(), { createXhr, onProgress });
    requests[0].upload.onload?.();
    expect(onProgress).toHaveBeenLastCalledWith(90);
    requests[0].respond();
    await promise;
  });

  it("bounds an image transfer when the native timeout event never arrives and ignores late success", async () => {
    const promise = uploadTicketFile(file(), { createXhr });
    const xhr = requests[0];
    const lateLoad = xhr.onload!;
    const rejected = expect(promise).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(TICKET_IMAGE_UPLOAD_TIMEOUT_MS - 1);
    expect(xhr.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(xhr.aborted).toBe(true);
    xhr.status = 200;
    xhr.responseText = JSON.stringify({ url: "late.jpg" });
    lateLoad();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives video processing its longer finite budget", async () => {
    const promise = uploadTicketFile(file("video/mp4"), { createXhr });
    expect(requests[0].timeout).toBe(TICKET_VIDEO_UPLOAD_TIMEOUT_MS);
    const rejected = expect(promise).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(TICKET_IMAGE_UPLOAD_TIMEOUT_MS);
    expect(requests[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(TICKET_VIDEO_UPLOAD_TIMEOUT_MS - TICKET_IMAGE_UPLOAD_TIMEOUT_MS);
    await rejected;
    expect(requests[0].aborted).toBe(true);
  });

  it("does not start a cancelled request, and aborts an in-flight request cleanly", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(uploadTicketFile(file(), { createXhr, signal: controller.signal })).rejects.toMatchObject({ reason: "cancelled" });
    expect(requests).toHaveLength(0);
    const active = new AbortController();
    const onProgress = vi.fn();
    const promise = uploadTicketFile(file(), { createXhr, signal: active.signal, onProgress });
    const lateProgress = requests[0].upload.onprogress!;
    const rejected = expect(promise).rejects.toMatchObject({ reason: "cancelled" });
    active.abort();
    await rejected;
    expect(requests[0].aborted).toBe(true);
    lateProgress({ lengthComputable: true, loaded: 1, total: 1 });
    expect(onProgress).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["onerror", "ontimeout", "onabort"] as const)("handles browser %s without leaking its timer", async event => {
    const promise = uploadTicketFile(file(), { createXhr });
    const rejected = expect(promise).rejects.toMatchObject({ reason: event === "onerror" ? "network" : event === "ontimeout" ? "timeout" : "cancelled" });
    requests[0][event]?.();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [503, { code: "STORAGE_BUSY" }, "busy"],
    [504, { code: "STORAGE_TIMEOUT" }, "timeout"],
    [503, { code: "STORAGE_UNAVAILABLE" }, "unavailable"],
    [499, { code: "STORAGE_ABORTED" }, "network"],
    [401, {}, "unauthorized"], [403, {}, "forbidden"], [413, {}, "too_large"],
    [415, { error: "صيغة HEIC غير مدعومة" }, "heic"], [415, {}, "unsupported"],
    [400, { error: "الملف فارغ (0 بايت)" }, "empty"],
    [500, { code: "UPLOAD_FAILED", error: "SELECT secret FROM internal_table" }, "failed"],
    [500, "<html>private gateway detail</html>", "failed"],
  ])("maps public response %s to a safe localized reason", async (status, body, reason) => {
    const promise = uploadTicketFile(file(), { createXhr });
    const rejected = expect(promise).rejects.toMatchObject({ reason });
    requests[0].respond(status as number, body);
    await rejected;
    for (const language of ["ar", "en", "ur"]) {
      const message = ticketUploadErrorText(new TicketFileUploadError(reason as any), language);
      expect(message.length).toBeGreaterThan(10);
      expect(message).not.toMatch(/SELECT|internal_table|gateway detail|<html>/);
    }
  });

  it.each(["invalid JSON", {}, { url: "" }, { url: 42 }])("requires a saved URL even on a successful HTTP response: %j", async body => {
    const promise = uploadTicketFile(file(), { createXhr });
    const rejected = expect(promise).rejects.toMatchObject({ reason: "invalid_response" });
    requests[0].respond(200, body);
    await rejected;
  });

  it("never exposes an arbitrary thrown error and supports all three interface languages", () => {
    expect(ticketUploadErrorText(new Error("SQL private detail"), "en")).toBe(ticketUploadText("en").failed);
    expect(ticketUploadText("ar").processing).not.toBe(ticketUploadText("en").processing);
    expect(ticketUploadText("ur").processing).not.toBe(ticketUploadText("en").processing);
    expect(ticketUploadText("unknown")).toEqual(ticketUploadText("ar"));
  });
});

describe("per-form ticket upload queue", () => {
  it("runs at most two transfers and starts queued files only after an active one finishes", async () => {
    const queue = new TicketFileUploadQueue(createXhr);
    const handlers = Array.from({ length: 4 }, callbacks);
    handlers.forEach((handler, index) => queue.enqueue(String(index), file(), handler));
    expect(requests).toHaveLength(2);
    expect(handlers[2].onStart).not.toHaveBeenCalled();
    requests[0].respond();
    await drain();
    expect(requests).toHaveLength(3);
    expect(handlers[0].onSuccess).toHaveBeenCalledOnce();
    expect(handlers[2].onStart).toHaveBeenCalledOnce();
    requests[1].respond();
    await drain();
    expect(requests).toHaveLength(4);
    requests[2].respond();
    requests[3].respond();
    await drain();
    expect(handlers.every(handler => handler.onSuccess.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels removed queued and active files without reporting results to the form", async () => {
    const queue = new TicketFileUploadQueue(createXhr);
    const first = callbacks(), second = callbacks(), removed = callbacks(), next = callbacks();
    queue.enqueue("first", file(), first);
    queue.enqueue("second", file(), second);
    queue.enqueue("removed", file(), removed);
    queue.enqueue("next", file(), next);
    queue.cancel("removed");
    queue.cancel("first");
    expect(requests[0].aborted).toBe(true);
    await drain();
    expect(requests).toHaveLength(3);
    expect(next.onStart).toHaveBeenCalledOnce();
    expect(removed.onStart).not.toHaveBeenCalled();
    expect(first.onSuccess).not.toHaveBeenCalled();
    expect(first.onError).not.toHaveBeenCalled();
    queue.dispose();
    await drain();
  });

  it("aborts active transfers on form disposal and drops all queued work and late callbacks", async () => {
    const queue = new TicketFileUploadQueue(createXhr);
    const handlers = Array.from({ length: 4 }, callbacks);
    handlers.forEach((handler, index) => queue.enqueue(String(index), file(), handler));
    const lateLoad = requests[0].onload!;
    queue.dispose();
    expect(requests.every(xhr => xhr.aborted)).toBe(true);
    lateLoad();
    await drain();
    expect(requests).toHaveLength(2);
    expect(handlers.every(handler => handler.onSuccess.mock.calls.length === 0 && handler.onError.mock.calls.length === 0)).toBe(true);
    expect(queue.enqueue("later", file(), callbacks())).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects duplicate jobs and retries only when the user explicitly enqueues the failed file", async () => {
    const queue = new TicketFileUploadQueue(createXhr);
    const handler = callbacks();
    expect(queue.enqueue("one", file(), handler)).toBe(true);
    expect(queue.enqueue("one", file(), callbacks())).toBe(false);
    requests[0].respond(503, { code: "STORAGE_BUSY" });
    await drain();
    expect(handler.onError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(TICKET_VIDEO_UPLOAD_TIMEOUT_MS);
    expect(requests).toHaveLength(1);
    expect(queue.enqueue("one", file(), handler)).toBe(true);
    expect(requests).toHaveLength(2);
    requests[1].respond();
    await drain();
    expect(handler.onSuccess).toHaveBeenCalledOnce();
  });
});
