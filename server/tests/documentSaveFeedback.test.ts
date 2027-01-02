import { afterEach, expect, it, vi } from "vitest";
import { createTRPCUntypedClient } from "@trpc/client";
import superjson from "superjson";
import { documentSaveFeedback } from "../../client/src/lib/document-save-feedback";
import { createReadTransport } from "../../client/src/lib/read-transport";
import { reservationExhausted, saveKeyHeader } from "../../shared/document-save";

const toast = vi.hoisted(() => ({ loading: vi.fn(), error: vi.fn(), dismiss: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

function setup() {
  const location = { href: "https://fixture.test/issues" };
  vi.stubGlobal("window", { location });
  const headers: string[] = [];
  const client = createTRPCUntypedClient({
    links: [documentSaveFeedback, createReadTransport("https://fixture.test/rpc", async (_, init) => {
      headers.push(new Headers(init?.headers).get(saveKeyHeader)!);
      if (headers.length === 1) return Response.json([{ error: superjson.serialize({
        message: reservationExhausted, code: -32603, data: { code: "SERVICE_UNAVAILABLE", httpStatus: 503 }
      }) }], {status: 503});
      return Response.json([{ result: {data: superjson.serialize("saved")} }]);
    })],
  });
  return { client, location, headers };
}

it("waits for a deliberate retry, never double sends and keeps the same save key", async () => {
  const { client, headers } = setup();
  const result = client.mutation("warehouseIssueBatches.create", { items: [1] });
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(headers).toHaveLength(1);
  const prompt = toast.error.mock.calls[0][1];
  prompt.action.onClick();
  prompt.action.onClick();
  await expect(result).resolves.toBe("saved");
  expect(headers[0]).toBeTruthy();
  expect(headers).toEqual([headers[0], headers[0]]);
});

it("does not resubmit from a prompt left on another page", async () => {
  const { client, location, headers } = setup();
  const result = expect(client.mutation("warehouseIssueBatches.create", {items:[1]})).rejects.toThrow(reservationExhausted);
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  location.href += "/other";
  toast.error.mock.calls[0][1].action.onClick();
  await result;
  expect(headers).toHaveLength(1);
});
