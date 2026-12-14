import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedDefaultsAsync } from "./bootstrapPostgresSchema";
import type { DbClient } from "./dbClient";
import { runMigrations } from "./migrations";
import { splitStatements } from "./snowflakeSql";

const schemaPath = join(fileURLToPath(new URL(".", import.meta.url)), "schema", "snowflake.sql");

/** Executes raw SQL with no dialect translation (DDL from snowflake.sql). */
export type RawSnowflakeExec = (sql: string) => Promise<Array<Record<string, unknown>>>;

/**
 * Creates any table from snowflake.sql that does not exist yet in the current schema.
 * One INFORMATION_SCHEMA lookup instead of 79 CREATE ... IF NOT EXISTS round trips on every start.
 * Returns the names of tables created.
 */
export async function createMissingSnowflakeTables(rawExec: RawSnowflakeExec): Promise<string[]> {
  const existingRows = await rawExec(
    "SELECT LOWER(TABLE_NAME) AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = CURRENT_SCHEMA()"
  );
  const existing = new Set(existingRows.map((row) => String(row.name)));
  const created: string[] = [];
  for (const statement of splitStatements(readFileSync(schemaPath, "utf8"))) {
    const match = /CREATE\s+(?:HYBRID\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(statement);
    if (!match) continue;
    const table = match[1].toLowerCase();
    if (existing.has(table)) continue;
    await rawExec(statement);
    created.push(table);
  }
  return created;
}

export async function bootstrapSnowflakeSchema(client: DbClient, rawExec: RawSnowflakeExec): Promise<void> {
  await createMissingSnowflakeTables(rawExec);
  // snowflake.sql already contains the final schema, so migration DDL is a no-op here; running the
  // registry keeps schema_migrations accurate and applies any data migrations (e.g. 009).
  await runMigrations(client);
  await seedDefaultsAsync(client);
}
