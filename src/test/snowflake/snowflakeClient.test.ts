import { describe, expect, it } from "vitest";
import { createRepositories } from "../../server/db/repositories";
import { createDatabase } from "../../server/db/database";
import type { DbClient } from "../../server/db/dbClient";
import { loadSnowflakeSchemaMeta } from "../../server/db/snowflakeClient";
import { upsertSql } from "../../server/db/sql";
import { createLargeHierarchyProject } from "../helpers/largeHierarchy";
import { defaultAppConfig } from "../../shared/appConfigDefaults";
import type { AppConfig } from "../../shared/appConfigTypes";

const accountOnlyConfig: AppConfig = {
  ...defaultAppConfig,
  dimensions: { ...defaultAppConfig.dimensions, enabledTypes: ["Account"], displayOrder: ["Account"] }
};

function freshClient(): DbClient {
  // setupSnowflake.ts maps this to a wiped and re-seeded DIMBUILDER_APP.TEST schema.
  return createDatabase(":memory:") as unknown as DbClient;
}

async function makeProject(client: DbClient, name = "SF") {
  const repos = createRepositories(client);
  const project = await repos.projects.create({ name, description: "", sourceFileName: "", createdBy: "local-admin" });
  const dimension = await repos.dimensions.create({
    projectId: project.id, sheetName: "Accounts", dimensionType: "Account", dimensionName: "Accounts",
    description: "", accessGroup: "Everyone", maintenanceGroup: "Everyone", inheritedDimension: "", sortOrder: 1, metadata: {}
  });
  return { repos, project, dimension };
}

describe("snowflake client semantics", () => {
  it("reports the snowflake dialect and seeds defaults", async () => {
    const client = freshClient();
    expect(client.dialect).toBe("snowflake");
    expect(await client.queryOne("SELECT id FROM users WHERE id = ?", ["local-admin"])).toEqual({ id: "local-admin" });
    const catalog = await client.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM property_default_catalog");
    expect(Number(catalog?.n)).toBeGreaterThan(0);
    expect(await client.queryOne("SELECT id FROM workflow_definitions WHERE id = ?", ["standard-review"])).toBeTruthy();
  });

  it("commits, rolls back, and joins nested transactions", async () => {
    const client = freshClient();
    const { project } = await makeProject(client);
    await client.transaction(async (tx) => {
      await tx.exec("UPDATE projects SET description = ? WHERE id = ?", ["committed", project.id]);
      await tx.transaction(async (inner) => {
        await inner.exec("UPDATE projects SET name = ? WHERE id = ?", ["nested", project.id]);
      });
    });
    expect(await client.queryOne("SELECT name, description FROM projects WHERE id = ?", [project.id]))
      .toEqual({ name: "nested", description: "committed" });

    await expect(client.transaction(async (tx) => {
      await tx.exec("UPDATE projects SET description = ? WHERE id = ?", ["rolled back", project.id]);
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect((await client.queryOne<{ description: string }>("SELECT description FROM projects WHERE id = ?", [project.id]))?.description)
      .toBe("committed");
  });

  it("routes statements issued through the outer client into the open transaction", async () => {
    const client = freshClient();
    const { project } = await makeProject(client);
    await expect(client.transaction(async () => {
      // Deliberately uses the outer client, like the call sites that ignore the tx argument.
      await client.exec("UPDATE projects SET description = ? WHERE id = ?", ["inside", project.id]);
      const seen = await client.queryOne<{ description: string }>("SELECT description FROM projects WHERE id = ?", [project.id]);
      expect(seen?.description).toBe("inside");
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect((await client.queryOne<{ description: string }>("SELECT description FROM projects WHERE id = ?", [project.id]))?.description).toBe("");
  });

  it("batches repeated inserts and reads them back inside and after the transaction", async () => {
    const client = freshClient();
    const { repos, project, dimension } = await makeProject(client);
    const started = Date.now();
    const issues = Array.from({ length: 2000 }, (_, i) => ({
      id: `issue-${i}`, projectId: project.id, dimensionId: dimension.id, entityType: "member" as const,
      entityId: `m${i}`, severity: "warning" as const, code: "TEST", message: `Message ${i}`, fieldName: "", rowNumber: i,
      createdAt: new Date().toISOString()
    }));
    await repos.issues.replaceForProject(project.id, issues as never);
    expect(await repos.issues.listByProject(project.id)).toHaveLength(2000);
    expect(Date.now() - started).toBeLessThan(120_000);
  });

  it("keeps SQLite LIKE case-insensitivity, backslash escapes and NULL ordering", async () => {
    const client = freshClient();
    const { project } = await makeProject(client, "Mixed_Case%Name");
    expect(await client.queryOne("SELECT id FROM projects WHERE name LIKE ?", ["mixed_case%"])).toEqual({ id: project.id });
    expect(await client.queryOne("SELECT id FROM projects WHERE LOWER(name) LIKE ? ESCAPE '\\'", ["mixed\\_case\\%name"]))
      .toEqual({ id: project.id });
    const rows = await client.query<{ v: string | null }>("SELECT column1 AS v FROM VALUES ('b'), (NULL), ('a') ORDER BY v");
    expect(rows.map((r) => r.v)).toEqual([null, "a", "b"]);
  });

  it("upserts with MERGE on the conflict target", async () => {
    const client = freshClient();
    const { project } = await makeProject(client);
    const sql = upsertSql("project_members", ["id", "project_id", "user_id", "role", "granted_by", "granted_at"], ["project_id", "user_id"], ["role"]);
    const ts = new Date().toISOString();
    await client.exec(sql, ["pm1", project.id, "u1", "viewer", "local-admin", ts]);
    await client.exec(sql, ["pm2", project.id, "u1", "editor", "local-admin", ts]);
    expect(await client.query("SELECT id, role FROM project_members WHERE project_id = ?", [project.id])).toEqual([{ id: "pm1", role: "editor" }]);
  });

  it("round-trips a 20 MB payload into a standard table", async () => {
    const client = freshClient();
    const { project } = await makeProject(client);
    const big = JSON.stringify({ data: "x".repeat(20_000_000) });
    await client.exec(
      "INSERT INTO project_snapshots (id, project_id, name, description, snapshot_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["snap-big", project.id, "big", "", big, "local-admin", new Date().toISOString()]
    );
    const row = await client.queryOne<{ n: number }>("SELECT LENGTH(snapshot_json) AS n FROM project_snapshots WHERE id = ?", ["snap-big"]);
    expect(Number(row?.n)).toBe(big.length);
  });
});

describe("snowflake cascade emulation", () => {
  it("deleting a project removes every dependent row", async () => {
    const client = freshClient();
    const repos = createRepositories(client);
    const { projectId } = await createLargeHierarchyProject(repos, accountOnlyConfig, { memberCount: 50 });
    await client.exec(
      "INSERT INTO project_snapshots (id, project_id, name, description, snapshot_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["snap-1", projectId, "s", "", "{}", "local-admin", new Date().toISOString()]
    );
    expect((await repos.members.listByProject(projectId)).length).toBeGreaterThan(0);

    await client.exec("DELETE FROM projects WHERE id = ?", [projectId]);

    const meta = loadSnowflakeSchemaMeta();
    const projectTables = meta.tables.filter((t) => t.columns.some((c) => c.name === "project_id")).map((t) => t.name);
    for (const table of projectTables) {
      const row = await client.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, [projectId]);
      expect(Number(row?.n), table).toBe(0);
    }
    const members = await client.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM dimension_members");
    expect(Number(members?.n)).toBe(0);
  });

  it("SET NULL references are cleared instead of deleted", async () => {
    const client = freshClient();
    const { project } = await makeProject(client);
    const ts = new Date().toISOString();
    await client.exec(
      "INSERT INTO project_baselines (id, project_id, name, source_type, source_file_name, baseline_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["b1", project.id, "base", "snapshot", "", "{}", "local-admin", ts]
    );
    await client.exec(
      "INSERT INTO change_sets (id, project_id, baseline_id, name, description, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["cs1", project.id, "b1", "cs", "", "draft", "local-admin", ts, ts]
    );
    await client.exec("DELETE FROM project_baselines WHERE id = ?", ["b1"]);
    expect(await client.queryOne("SELECT baseline_id FROM change_sets WHERE id = ?", ["cs1"])).toEqual({ baseline_id: null });
  });
});

describe("snowflake repository parity", () => {
  it("bulk inserts 5,000 members", async () => {
    const client = freshClient();
    const repos = createRepositories(client);
    const started = Date.now();
    const { projectId } = await createLargeHierarchyProject(repos, accountOnlyConfig, { memberCount: 5000 });
    expect(await repos.members.countByProject(projectId)).toBe(5000);
    expect(Date.now() - started).toBeLessThan(240_000);
  });
});
