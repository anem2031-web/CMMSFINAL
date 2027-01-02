import { afterEach, describe, expect, it, vi } from "vitest";
import { createTRPCUntypedClient } from "@trpc/client";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import superjson from "superjson";
import { runDocumentTransaction, withSaveRequest } from "../services/document-save";
import { allocateDocumentNumber } from "../services/document-numbering";
import { reservationExhausted, reservationRepeated, saveKeyHeader } from "../../shared/document-save";
import { createReadTransport } from "../../client/src/lib/read-transport";
import { numberingQuery } from "./fixtures/numbering";

const path = "purchaseOrders.create";
const key = "08da7ab5-af97-4f93-a1a7-678562303315";
const date = new Date("2027-02-03T12:00:00Z");
const dbError = (errno: number) => Object.assign(new Error("driver error"), { errno });
const conflict = () => new Error("wrapped", { cause: dbError(1213) });
afterEach(() => vi.useRealTimers());

function fixture() {
  const dialect = new MySqlDialect();
  let state = { sequence: 0, saved: [] as string[], claims: new Set<string>() };
  const events: string[] = [];
  const options = { failAfter: 0, failReservation: 0, failCommit: false, failRollback: false, failClaim: false };
  function connection(pending: typeof state) {
    return {
      async execute(q: SQL) {
        const { sql, params } = dialect.sqlToQuery(q);
        if (sql.includes("document_save_requests")) {
          const id = params[0] + "/" + params[1];
          if (options.failClaim) throw dbError(1146);
          if (pending.claims.has(id)) throw dbError(1062);
          pending.claims.add(id);
          return [{ affectedRows: 1 }];
        }
        if (options.failAfter > 0 && pending.saved.length === options.failAfter) {
          options.failAfter = 0;
          throw dbError(1205);
        }
        if (options.failReservation > 0) { options.failReservation--; throw conflict(); }
        if (sql.includes("purchase_order_year_sequences")) {
          if (sql.startsWith("INSERT")) { pending.sequence++; return [{ affectedRows: 1 }]; }
          return [[{ lastNumber: pending.sequence }]];
        }
        if (sql.includes("purchase_order_number_counter")) return [[]];
        return numberingQuery(pending, "PM", sql, params);
      },
      save(code: string) { pending.saved.push(code); },
    };
  }
  type Tx = ReturnType<typeof connection>;
  let queue = Promise.resolve();
  function transaction<T>(work: (tx: Tx) => Promise<T>) {
    const result = queue.then(async () => {
      events.push("begin");
      const pending = structuredClone(state);
      let value: T;
      try { value = await work(connection(pending)); }
      catch (e) {
        events.push("rollback");
        if (options.failRollback) throw dbError(1205);
        throw e;
      }
      state = pending;
      events.push("commit");
      if (options.failCommit) throw dbError(1205);
      return value;
    });
    queue = result.then(() => {}, () => {});
    return result;
  }
  function save(actor = 7, request = key, series: "PR" | "PM" = "PR", count = 1) {
    return withSaveRequest(actor, path, "-," + request, 1, () =>
      runDocumentTransaction<Tx, void>(transaction, async tx => {
        for (let i = 0; i < count; i++) tx.save(await allocateDocumentNumber(tx, series, date));
      }));
  }
  return { state: () => state, options, events, transaction, save };
}

describe("number reservation safety", () => {
  it("has no scheduled waits on normal saves and claims a multi-number action once", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.save(7, key, "PM", 2);
    expect(f.state().saved).toEqual(["PM-27-001","PM-27-002"]);
    expect(f.state().claims.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("waits outside the rolled back transaction for 1s then 2s and saves exactly once", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.options.failReservation = 2;
    const done = f.save();
    await vi.advanceTimersByTimeAsync(999);
    expect(f.events).toEqual(["begin","rollback"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.events).toEqual(["begin","rollback","begin","rollback"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(f.events.slice(-2)).toEqual(["begin","commit"]);
    expect(f.state().saved).toEqual(["PR-27-001"]);
  });
  it("rolls back the first number and its claim if a later number in the same transaction times out", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.options.failAfter = 1;
    const done = f.save(7,key,"PM",2);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(f.events).toEqual(["begin","rollback","begin","commit"]);
    expect(f.state().saved).toEqual(["PM-27-001","PM-27-002"]);
    expect(f.state().claims.size).toBe(1);
  });
  it("stops at three and accepts the same key on a later manual attempt", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.options.failReservation = 3;
    const failed = expect(f.save()).rejects.toThrow(reservationExhausted);
    await vi.runAllTimersAsync();
    await failed;
    expect(f.events.filter(e => e === "begin")).toHaveLength(3);
    expect(f.state().sequence).toBe(0);
    await f.save();
    expect(f.state().saved).toEqual(["PR-27-001"]);
  });
  it("does not replay a lost commit reply, even for a driver timeout, and denies a duplicate", async () => {
    const f = fixture();
    f.options.failCommit = true;
    await expect(f.save()).rejects.toMatchObject({ errno: 1205 });
    expect(f.events).toEqual(["begin","commit"]);
    f.options.failCommit = false;
    await expect(f.save()).rejects.toThrow(reservationRepeated);
    expect(f.state().saved).toEqual(["PR-27-001"]);
    expect(f.state().sequence).toBe(1);
  });
  it("keeps concurrent identical keys separate by actor", async () => {
    const f = fixture();
    const outcomes = await Promise.allSettled([f.save(),f.save(),f.save(8)]);
    expect(outcomes.map(o => o.status)).toEqual(["fulfilled","rejected","fulfilled"]);
    expect(f.state().saved).toEqual(["PR-27-001","PR-27-002"]);
  });
  it("will not retry a rollback failure or a missing claim table", async () => {
    const f = fixture();
    f.options.failRollback = true;
    f.options.failReservation = 1;
    await expect(f.save()).rejects.toMatchObject({ errno: 1205 });
    f.options.failRollback = false;
    f.options.failClaim = true;
    await expect(f.save()).rejects.toMatchObject({ errno: 1146 });
    expect(f.events).toEqual(["begin","rollback","begin","rollback"]);
    expect(f.state().saved).toEqual([]);
  });
  it("does not retry business errors, later writes, or capture unnumbered actions", async () => {
    const f = fixture();
    const work = vi.fn(async (tx: Parameters<Parameters<typeof f.transaction>[0]>[0]) => {
      tx.save(await allocateDocumentNumber(tx, "PR", date));
      throw conflict();
    });
    await expect(runDocumentTransaction(f.transaction,work)).rejects.toThrow("wrapped");
    expect(work).toHaveBeenCalledTimes(1);
    expect(() => withSaveRequest(1,path,"bad",0,()=>true)).toThrow("مفتاح");
    expect(withSaveRequest(1,"auth.logout","bad",0,()=>true)).toBe(true);
  });
});

it("reuses the exact operation key on a lost response, keeps batch positions and resets after success", async () => {
  const headers: string[] = [];
  const client = createTRPCUntypedClient({ links: [createReadTransport("https://fixture.test/trpc", async (url,init) => {
    headers.push(new Headers(init?.headers).get(saveKeyHeader) ?? "");
    if (headers.length === 1) throw new Error("reply lost");
    const results = String(url).split("?")[0].split(",").map(() => ({result:{ data:superjson.serialize("ok") }}));
    return Response.json(results);
  })] });
  const send = () => client.mutation(path, { items: ["sample"] });
  await expect(send()).rejects.toThrow("reply lost");
  await Promise.all([client.mutation("other"),send()]);
  await send();
  expect(headers[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(headers[1]).toBe("-," + headers[0]);
  expect(headers[2]).not.toBe(headers[0]);
});
