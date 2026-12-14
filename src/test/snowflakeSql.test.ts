import { describe, expect, it } from "vitest";
import {
  batchableInsertTable,
  buildCascadePlan,
  expandLargeParams,
  isNoOpStatement,
  LARGE_PARAM_CHUNK,
  normalizeParam,
  normalizeRow,
  parseDelete,
  planChunkedInsert,
  rewriteLexical,
  splitStatements,
  translateStatement,
  translateUpsert,
  type SchemaMeta
} from "../server/db/snowflakeSql";
import { loadSnowflakeSchemaMeta } from "../server/db/snowflakeClient";
import { upsertSql, insertIgnoreSql } from "../server/db/sql";
import { snowflakeColumnDefinition } from "../server/db/migrationUtils";

const meta: SchemaMeta = {
  tables: [
    { name: "projects", kind: "hybrid", columns: [], primaryKey: ["id"], uniqueKeys: [] },
    { name: "dimensions", kind: "hybrid", columns: [], primaryKey: ["id"], uniqueKeys: [] },
    { name: "dimension_members", kind: "hybrid", columns: [], primaryKey: ["id"], uniqueKeys: [] },
    { name: "change_sets", kind: "hybrid", columns: [], primaryKey: ["id"], uniqueKeys: [] },
    { name: "project_baselines", kind: "standard", columns: [], primaryKey: ["id"], uniqueKeys: [] },
    { name: "users", kind: "hybrid", columns: [], primaryKey: ["id"], uniqueKeys: [] }
  ],
  foreignKeys: [
    { table: "dimensions", column: "project_id", refTable: "projects", refColumn: "id", onDelete: "CASCADE", declared: true },
    { table: "dimension_members", column: "dimension_id", refTable: "dimensions", refColumn: "id", onDelete: "CASCADE", declared: true },
    { table: "project_baselines", column: "project_id", refTable: "projects", refColumn: "id", onDelete: "CASCADE", declared: false },
    { table: "change_sets", column: "baseline_id", refTable: "project_baselines", refColumn: "id", onDelete: "SET NULL", declared: false },
    { table: "change_sets", column: "granted_by", refTable: "users", refColumn: "id", onDelete: "NO ACTION", declared: false }
  ],
  tableOrder: ["projects", "users", "dimensions", "dimension_members", "project_baselines", "change_sets"]
};

describe("snowflakeSql lexical rewrite", () => {
  it("turns LIKE into ILIKE outside literals only", () => {
    expect(rewriteLexical("SELECT * FROM t WHERE name LIKE ? AND note = 'LIKE me'"))
      .toBe("SELECT * FROM t WHERE name ILIKE ? AND note = 'LIKE me'");
    expect(rewriteLexical("WHERE a NOT LIKE ?")).toBe("WHERE a NOT ILIKE ?");
    expect(rewriteLexical("SELECT unlike_col FROM t")).toBe("SELECT unlike_col FROM t");
  });

  it("doubles backslashes inside string literals (SQLite treats them literally)", () => {
    expect(rewriteLexical("LOWER(x) LIKE ? ESCAPE '\\'")).toBe("LOWER(x) ILIKE ? ESCAPE '\\\\'");
    expect(rewriteLexical("SELECT 'it''s \\n'")).toBe("SELECT 'it''s \\\\n'");
  });
});

describe("snowflakeSql upserts", () => {
  it("translates ON CONFLICT DO UPDATE with excluded references into MERGE", () => {
    const sql = upsertSql("project_members", ["id", "project_id", "user_id", "role"], ["project_id", "user_id"], ["role"]);
    expect(translateUpsert(sql, meta)).toBe(
      "MERGE INTO project_members tgt USING (SELECT ? AS id, ? AS project_id, ? AS user_id, ? AS role) src " +
      "ON tgt.project_id = src.project_id AND tgt.user_id = src.user_id " +
      "WHEN MATCHED THEN UPDATE SET role = src.role " +
      "WHEN NOT MATCHED THEN INSERT (id, project_id, user_id, role) VALUES (src.id, src.project_id, src.user_id, src.role)"
    );
  });

  it("translates DO NOTHING and lower-case excluded across lines", () => {
    expect(translateUpsert(insertIgnoreSql("users", ["id", "email"], ["id"]), meta)).toBe(
      "MERGE INTO users tgt USING (SELECT ? AS id, ? AS email) src ON tgt.id = src.id " +
      "WHEN NOT MATCHED THEN INSERT (id, email) VALUES (src.id, src.email)"
    );
    const multiLine = `INSERT INTO varying_property_values (
        id, value, updated_at
      ) VALUES (?, ?, ?)
      ON CONFLICT(id)
      DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at`;
    expect(translateUpsert(multiLine, meta)).toContain("WHEN MATCHED THEN UPDATE SET value = src.value,\n        updated_at = src.updated_at");
  });

  it("translates INSERT OR IGNORE / OR REPLACE on the primary key", () => {
    expect(translateUpsert("INSERT OR IGNORE INTO users (id, email) VALUES (?, ?)", meta))
      .toBe("MERGE INTO users tgt USING (SELECT ? AS id, ? AS email) src ON tgt.id = src.id WHEN NOT MATCHED THEN INSERT (id, email) VALUES (src.id, src.email)");
    expect(translateUpsert("INSERT OR REPLACE INTO users (id, email) VALUES (?, ?)", meta))
      .toContain("WHEN MATCHED THEN UPDATE SET email = src.email");
  });

  it("leaves non-upsert statements untouched", () => {
    expect(translateUpsert("INSERT INTO users (id) VALUES (?)", meta)).toBeNull();
  });
});

describe("snowflakeSql statement handling", () => {
  it("splits scripts on top-level semicolons", () => {
    expect(splitStatements("CREATE TABLE a (x TEXT DEFAULT ';');\n-- note; here\nCREATE INDEX i ON a(x);"))
      .toEqual(["CREATE TABLE a (x TEXT DEFAULT ';')", "CREATE INDEX i ON a(x)"]);
  });

  it("treats PRAGMA, CREATE INDEX and known CREATE TABLE as no-ops", () => {
    expect(isNoOpStatement("PRAGMA foreign_keys = ON", meta)).toBe(true);
    expect(isNoOpStatement("CREATE UNIQUE INDEX IF NOT EXISTS x ON users(email)", meta)).toBe(true);
    expect(isNoOpStatement("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY)", meta)).toBe(true);
    expect(isNoOpStatement("CREATE TABLE IF NOT EXISTS brand_new (id TEXT PRIMARY KEY)", meta)).toBe(false);
    expect(translateStatement("PRAGMA table_info(users);", meta)).toBeNull();
  });

  it("recognises batchable single-row inserts", () => {
    expect(batchableInsertTable("INSERT INTO validation_issues (id, code) VALUES (?, ?)")).toBe("validation_issues");
    expect(batchableInsertTable("INSERT INTO t (id) VALUES (?), (?)")).toBeNull();
    expect(batchableInsertTable("INSERT INTO t (id, n) VALUES (?, 1)")).toBeNull();
  });

  it("parses deletes", () => {
    expect(parseDelete("DELETE FROM projects WHERE id = ?")).toEqual({ table: "projects", where: "id = ?" });
    expect(parseDelete("DELETE FROM projects")).toEqual({ table: "projects", where: null });
    expect(parseDelete("SELECT 1")).toBeNull();
  });
});

describe("snowflakeSql cascade emulation", () => {
  it("deletes grandchildren before children and nulls SET NULL references", () => {
    const plan = buildCascadePlan(meta, "projects", "id = ?", ["p1"]);
    expect(plan.statements.map((s) => s.sql)).toEqual([
      "DELETE FROM dimension_members WHERE dimension_id IN (SELECT id FROM dimensions WHERE project_id IN (SELECT id FROM projects WHERE id = ?))",
      "DELETE FROM dimensions WHERE project_id IN (SELECT id FROM projects WHERE id = ?)",
      "UPDATE change_sets SET baseline_id = NULL WHERE baseline_id IN (SELECT id FROM project_baselines WHERE project_id IN (SELECT id FROM projects WHERE id = ?))",
      "DELETE FROM project_baselines WHERE project_id IN (SELECT id FROM projects WHERE id = ?)"
    ]);
    expect(plan.statements.every((s) => s.params.length === 1 && s.params[0] === "p1")).toBe(true);
  });

  it("guards undeclared NO ACTION references like SQLite's FK check", () => {
    const plan = buildCascadePlan(meta, "users", "id IN (?, ?)", ["u1", "u2"]);
    expect(plan.statements).toEqual([]);
    expect(plan.guards).toEqual([
      { sql: "SELECT COUNT(*) AS n FROM change_sets WHERE granted_by IN (SELECT id FROM users WHERE id IN (?, ?))", params: ["u1", "u2"] }
    ]);
  });
});

describe("snowflakeSql values", () => {
  it("plans chunked inserts that append large values by primary key", () => {
    const big = "b".repeat(LARGE_PARAM_CHUNK + 10);
    const steps = planChunkedInsert("INSERT INTO users (id, email) VALUES (?, ?)", ["u1", big], meta)!;
    expect(steps).toHaveLength(2);
    expect((steps[0].params[1] as string).length).toBe(LARGE_PARAM_CHUNK);
    expect(steps[1]).toEqual({ sql: "UPDATE users SET email = email || ? WHERE id = ?", params: ["b".repeat(10), "u1"] });
    expect(planChunkedInsert("INSERT INTO users (id, email) VALUES (?, ?)", ["u1", "small"], meta)).toBeNull();
  });

  it("splits oversized string binds into concatenated chunks", () => {
    const big = "a".repeat(LARGE_PARAM_CHUNK * 2 + 5);
    const { sql, params } = expandLargeParams("INSERT INTO t (id, note, body) VALUES (?, '?', ?)", ["x", big]);
    expect(sql).toBe("INSERT INTO t (id, note, body) VALUES (?, '?', (? || ? || ?))");
    expect(params).toHaveLength(4);
    expect((params.slice(1) as string[]).join("")).toBe(big);
    expect(expandLargeParams("SELECT ?", ["small"])).toEqual({ sql: "SELECT ?", params: ["small"] });
  });

  it("normalises params and rows", () => {
    expect([true, false, undefined, 5n, null].map(normalizeParam)).toEqual([1, 0, null, "5", null]);
    expect(normalizeRow({ ID: "a", MEMBER_KEY: "b" })).toEqual({ id: "a", member_key: "b" });
  });

  it("maps migration column definitions", () => {
    expect(snowflakeColumnDefinition("TEXT REFERENCES dimensions(id) ON DELETE CASCADE")).toBe("VARCHAR");
    expect(snowflakeColumnDefinition("INTEGER NOT NULL DEFAULT 0")).toBe("NUMBER(38,0) NOT NULL DEFAULT 0");
  });
});

describe("generated Snowflake schema metadata", () => {
  const generated = loadSnowflakeSchemaMeta();

  it("covers every table with a primary key and a consistent FK map", () => {
    expect(generated.tables.length).toBeGreaterThanOrEqual(79);
    const names = new Set(generated.tables.map((t) => t.name));
    for (const table of generated.tables) expect(table.primaryKey.length).toBeGreaterThan(0);
    for (const fk of generated.foreignKeys) {
      expect(names.has(fk.table)).toBe(true);
      expect(names.has(fk.refTable)).toBe(true);
    }
    expect(generated.tableOrder.length).toBe(generated.tables.length);
  });

  it("orders parents before children for loading", () => {
    const position = new Map(generated.tableOrder.map((t, i) => [t, i]));
    for (const fk of generated.foreignKeys) {
      if (fk.table === fk.refTable) continue;
      expect(position.get(fk.refTable)!).toBeLessThan(position.get(fk.table)!);
    }
  });

  it("never declares a hybrid foreign key on a nullable column", () => {
    for (const fk of generated.foreignKeys.filter((f) => f.declared)) {
      const table = generated.tables.find((t) => t.name === fk.table)!;
      expect(table.kind).toBe("hybrid");
      expect(table.columns.find((c) => c.name === fk.column)!.notNull).toBe(true);
    }
  });

  it("projects deletion cascades to members and relationships", () => {
    const plan = buildCascadePlan(generated, "projects", "id = ?", ["p"]);
    const deleted = plan.statements.map((s) => s.sql.split(" ")[2]);
    expect(deleted).toContain("dimension_members");
    expect(deleted).toContain("dimension_relationships");
    expect(deleted).toContain("validation_issues");
    expect(deleted.indexOf("dimension_members")).toBeLessThan(deleted.indexOf("dimensions"));
  });
});
