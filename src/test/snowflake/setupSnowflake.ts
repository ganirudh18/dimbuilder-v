/**
 * Vitest setup for `npm run test:snowflake`.
 *
 * Re-runs the existing SQLite-oriented test suites against Snowflake hybrid tables: every
 * createDatabase(":memory:") call (and createApp's default) returns a DbClient backed by one shared
 * Snowflake connection pool whose data is wiped and re-seeded first, mirroring a fresh in-memory
 * SQLite database. File-backed createDatabase(path) calls keep using real SQLite.
 */
import { vi } from "vitest";
import { seedDefaultsAsync } from "../../server/db/bootstrapPostgresSchema";
import type { DbClient } from "../../server/db/dbClient";
import { createSnowflakeClient, loadSnowflakeSchemaMeta, type SnowflakeDbClient } from "../../server/db/snowflakeClient";
import { snowflakeTestConfig } from "./sfTestEnv";

const shared: SnowflakeDbClient = await createSnowflakeClient(snowflakeTestConfig(), 4);
const tableOrder = loadSnowflakeSchemaMeta().tableOrder;
let resetChain: Promise<void> = Promise.resolve();

async function resetData(): Promise<void> {
  // One round trip to find non-empty tables, then delete only those (children first).
  const resettable = tableOrder.filter((t) => t !== "schema_migrations");
  const counts = await shared.rawExec(
    resettable.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`).join(" UNION ALL ")
  );
  const nonEmpty = new Set(counts.filter((r) => Number(r.n) > 0).map((r) => String(r.t)));
  const toDelete = [...resettable].reverse().filter((t) => nonEmpty.has(t));
  if (toDelete.length > 0) {
    await shared.transaction(async () => {
      for (const table of toDelete) await shared.rawExec(`DELETE FROM ${table}`);
    });
  }
  await seedDefaultsAsync(shared);
}

export function freshSnowflakeDatabase(): DbClient {
  resetChain = resetChain.then(resetData);
  const ready = resetChain;
  return {
    dialect: "snowflake",
    exec: async (sql, params) => { await ready; return shared.exec(sql, params); },
    run: async (sql, params) => { await ready; return shared.run(sql, params); },
    query: async (sql, params) => { await ready; return shared.query(sql, params); },
    queryOne: async (sql, params) => { await ready; return shared.queryOne(sql, params); },
    transaction: async (fn) => { await ready; return shared.transaction(fn); },
    // The pool is shared across the whole run; individual tests must not close it.
    close: async () => undefined
  };
}

vi.mock("../../server/db/database", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/db/database")>();
  return {
    ...original,
    createDatabase: (filename?: string) =>
      filename && filename !== ":memory:" ? original.createDatabase(filename) : freshSnowflakeDatabase()
  };
});

vi.mock("../../server/db/sqliteClient", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/db/sqliteClient")>();
  return {
    ...original,
    createSqliteClient: async (filename: string) =>
      filename === ":memory:" ? freshSnowflakeDatabase() : original.createSqliteClient(filename)
  };
});
