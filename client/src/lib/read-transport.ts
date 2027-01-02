import { tap } from "@trpc/server/observable";
import { createSaveKeys } from "./document-save";
import { httpBatchLink, httpLink, splitLink } from "@trpc/client";
import superjson from "superjson";
import { createGestureHeaders } from "./interface-timestamps";
import { systemUsageRequestHeaders } from "./system-usage-tracker";

/** Keep interactive reads from waiting for unrelated work in an HTTP batch.
 * This only changes transport. Every operation still passes the server guards.
 * No permission/result cache is introduced, and mutations retain their transport.
 */
export const independentReadOptions = { trpc: { context: { independentRead: true } } } as const;

export function createReadTransport(url = "/api/trpc", fetcher: typeof fetch = globalThis.fetch) {
  const options = { url, transformer: superjson, headers: systemUsageRequestHeaders,
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
    fetcher(input, { ...init, credentials: "include" }) };
  const gestures = createGestureHeaders();
  const saves = createSaveKeys();
  const transport = splitLink({
    condition: operation => operation.type === "query" && operation.context.independentRead === true,
    true: httpLink(options),
    false: httpBatchLink({
      ...options,
      headers: async ({ opList }) => ({ ...systemUsageRequestHeaders(), ...gestures.headers(opList), ...await saves.headers(opList) }),
    }),
  });
  const linked: typeof transport = runtime => {
    const link = transport(runtime);
    return call => {
      gestures.capture(call.op);
      const response = link(call);
      return call.op.type === "mutation" ? response.pipe(tap({ next: () => saves.complete(call.op) })) : response;
    };
  };
  return linked;
}
