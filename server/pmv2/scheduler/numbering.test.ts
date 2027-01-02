import { afterEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { numberingQuery } from "../../tests/fixtures/numbering";
import { pmv2Tasks } from "../../../drizzle/schema";
import { Pmv2DbSchedulerRepository } from "./repository";

const ports = vi.hoisted(() => ({ getDb: vi.fn(), audit: vi.fn() }));
vi.mock("../../_core/db/client", () => ({ getDb: ports.getDb }));
vi.mock("../audit/service", () => ({ writePmv2Audit: ports.audit }));
vi.mock("../translation-queue", () => ({ queuePmv2Translation: vi.fn() }));

const input = { programId: 4, programTargetId: 6, teamId: 8, dueDate: "2026-12-31" };
function fixture() {
  const dialect = new MySqlDialect();
  const state = { sequence: 0 };
  const lookup = vi.fn().mockResolvedValue([]);
  const insert = vi.fn().mockResolvedValue([{ insertId: 10 }]);
  const transaction = vi.fn(async work => {
    const pending = { ...state };
    const id = await work({
      async execute(query: SQL) {
        const { sql, params } = dialect.sqlToQuery(query);
        return numberingQuery(pending, "PM", sql, params);
      },
      insert(table: unknown) {
        expect(table).toBe(pmv2Tasks);
        return { values: insert };
      },
    });
    Object.assign(state, pending);
    return id;
  });
  ports.getDb.mockResolvedValue({
    select: () => ({ from: () => ({ where: () => ({ limit: lookup }) }) }),
    transaction,
  });
  return { repo: new Pmv2DbSchedulerRepository(), state, lookup, transaction, insert };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("PM execution numbering in the standard scheduler", () => {
  it("uses the Riyadh creation year, preserves the original due-date key and reuses the task", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T21:00:00Z"));
    const { repo, state, lookup, transaction, insert } = fixture();
    expect(await repo.getOrCreateTask(input)).toEqual({ id: 10, created: true });
    expect(insert).toHaveBeenCalledWith({ ...input, status: "pending", taskNumber: "PMV2-20261231-P4-T6", displayNumber: "PM-27-001" });
    lookup.mockResolvedValueOnce([{ id: 10 }]);
    expect(await repo.getOrCreateTask(input)).toEqual({ id: 10, created: false });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(state.sequence).toBe(1);
    expect(ports.audit).toHaveBeenCalledTimes(1);
  });

  it("rolls back the reservation if another writer created the same task", async () => {
    const { repo, state, lookup, insert } = fixture();
    lookup.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 32 }]);
    insert.mockRejectedValueOnce({ cause: { code: "ER_DUP_ENTRY" } });
    expect(await repo.getOrCreateTask(input)).toEqual({ id: 32, created: false });
    expect(state.sequence).toBe(0);
    expect(ports.audit).not.toHaveBeenCalled();
  });

  it("propagates an unrelated duplicate and never fabricates a successful task", async () => {
    const { repo, state, insert } = fixture();
    const error = { errno: 1062 };
    insert.mockRejectedValueOnce(error);
    await expect(repo.getOrCreateTask(input)).rejects.toBe(error);
    expect(state.sequence).toBe(0);
    expect(ports.audit).not.toHaveBeenCalled();
  });
});
