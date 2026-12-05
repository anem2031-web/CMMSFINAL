import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  write: vi.fn(), read: vi.fn(), unlink: vi.fn(), kill: vi.fn(), save: vi.fn(),
  handlers: {} as Record<string, (...args: any[]) => void>,
}));
vi.mock("fs", () => ({ promises: { writeFile: mocks.write, readFile: mocks.read, unlink: mocks.unlink } }));
vi.mock("@ffmpeg-installer/ffmpeg", () => ({ default: { path: "fixture-ffmpeg" } }));
vi.mock("fluent-ffmpeg", () => {
  const factory: any = () => {
    const command: any = { videoCodec: () => command, audioCodec: () => command, outputOptions: () => command,
      on: (event: string, handler: (...args: any[]) => void) => { mocks.handlers[event] = handler; return command; },
      save: mocks.save, kill: mocks.kill };
    return command;
  };
  factory.setFfmpegPath = vi.fn(); return { default: factory };
});
import { transcodeVideoToCompatibleMp4 } from "../_core/videoTranscode";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks(); mocks.handlers = {};
  mocks.write.mockResolvedValue(undefined); mocks.read.mockResolvedValue(Buffer.from("converted")); mocks.unlink.mockResolvedValue(undefined);
});

describe("Upload video cancellation without files or processes", () => {
  it("does not write an already cancelled upload", async () => {
    const controller = new AbortController(); controller.abort(new Error("fixture stop"));
    await expect(transcodeVideoToCompatibleMp4(Buffer.from("input"), { signal: controller.signal })).rejects.toThrow("fixture stop");
    expect(mocks.write).not.toHaveBeenCalled(); expect(mocks.save).not.toHaveBeenCalled();
  });
  it("kills conversion and settles immediately even if ffmpeg never emits an end/error", async () => {
    const controller = new AbortController();
    const pending = transcodeVideoToCompatibleMp4(Buffer.from("input"), { signal: controller.signal });
    await tick();
    expect(mocks.save).toHaveBeenCalledOnce();
    const failed = expect(pending).rejects.toThrow("fixture stop");
    controller.abort(new Error("fixture stop")); await failed;
    expect(mocks.kill).toHaveBeenCalledWith("SIGKILL"); expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.unlink).toHaveBeenCalledTimes(2);
    mocks.handlers.start(); expect(mocks.kill).toHaveBeenCalledTimes(2);
    const beforeLateExit = mocks.unlink.mock.calls.length;
    mocks.handlers.error(new Error("child stopped")); await tick();
    expect(mocks.unlink.mock.calls.length).toBeGreaterThan(beforeLateExit);
    expect(new Set(mocks.unlink.mock.calls.map(call => call[0])).size).toBe(2);
  });
  it("keeps normal conversion output and removes both temporary files", async () => {
    const pending = transcodeVideoToCompatibleMp4(Buffer.from("input")); await tick();
    mocks.handlers.end(); expect(await pending).toEqual(Buffer.from("converted"));
    expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.unlink).toHaveBeenCalledTimes(2);
  });
});
