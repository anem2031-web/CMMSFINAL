import { expect, it, vi } from "vitest";
import { purchaseSpecificationsDatabase } from "../../tests/fixtures/purchaseSpecificationsDatabase";
import { pmv2TaskReadService } from "./read-service";

const getDb = vi.hoisted(() => vi.fn());
vi.mock("../../_core/db/client", () => ({ getDb }));
vi.mock("../security/unified-team-names", () => ({ loadUnifiedTeamNames: async () => new Map() }));

it("lists the same task by its two references, retaining old rows, filters and total", async () => {
  const f = purchaseSpecificationsDatabase();
  try {
    getDb.mockResolvedValue(f.db);
    f.memory.exec(`
      CREATE TABLE pmv2_tasks(id INTEGER,taskNumber TEXT,displayNumber TEXT,dueDate TEXT,status TEXT,programId INTEGER,programTargetId INTEGER,teamId INTEGER);
      CREATE TABLE pmv2_programs(id INTEGER,checklistId INTEGER,estimatedDurationMinutes INTEGER);
      CREATE TABLE pmv2_program_targets(id INTEGER,siteId INTEGER,sectionId INTEGER,assetId INTEGER);
      CREATE TABLE pmv2_teams(id INTEGER,code TEXT);
      CREATE TABLE pmv2_checklists(id INTEGER,name TEXT);
      CREATE TABLE sites(id INTEGER,name TEXT);
      CREATE TABLE sections(id INTEGER,name TEXT);
      CREATE TABLE assets(id INTEGER,name TEXT);
      INSERT INTO pmv2_programs VALUES(4,1,30);
      INSERT INTO pmv2_checklists VALUES(1,'Checklist');
      INSERT INTO pmv2_teams VALUES(8,'Team');
      INSERT INTO pmv2_program_targets VALUES(6,1,2,3);
      INSERT INTO pmv2_tasks VALUES
        (1,'PMV2-20261231-P4-T6',NULL,'2026-12-31','completed',4,6,8),
        (2,'PMV2-20270101-P4-T6','PM-27-001','2027-01-01','pending',4,6,8);
    `);
    for (const search of ["PM-27-001", "PMV2-20270101-P4-T6"]) {
      const page = await pmv2TaskReadService.listTasks({ search });
      expect(page.total).toBe(1);
      expect(page.items).toMatchObject([{ id: 2, taskNumber: "PM-27-001" }]);
      expect((await pmv2TaskReadService.listTasks({ search, teamId: 9 })).total).toBe(0);
    }
    const old = await pmv2TaskReadService.listTasks({ search: "PMV2-20261231" });
    expect(old.items).toMatchObject([{ id: 1, taskNumber: "PMV2-20261231-P4-T6" }]);
  } finally {
    f.close();
  }
});
