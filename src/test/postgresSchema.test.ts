import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bootstrapPostgresSchema } from "../server/db/bootstrapPostgresSchema";
import { createPostgresClient } from "../server/db/postgresClient";

const url = process.env.PG_TEST_URL;
const schemaPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "server",
  "db",
  "schema",
  "postgres.sql"
);

describe.skipIf(!url)("postgres schema", () => {
  it("applies postgres.sql without error", async () => {
    const client = await createPostgresClient(url!);
    const sql = readFileSync(schemaPath, "utf8");
    await client.exec(sql);
    const tables = await client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
    );
    expect(tables.some((table) => table.tablename === "projects")).toBe(true);
    await client.close();
  });

  // Regression coverage for a real bug: SQLite-only columns/tables added via
  // database.ts's evolveSchema() (project versioning) and migrations.ts's
  // async migration registry (entity approval staging) must also exist on
  // Postgres once bootstrapPostgresSchema() runs. createPostgresClient() now
  // calls bootstrapPostgresSchema() automatically, so a plain client is enough.
  it("creates project_versions table and version columns on projects", async () => {
    const client = await createPostgresClient(url!);
    const tables = await client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
    );
    expect(tables.some((table) => table.tablename === "project_versions")).toBe(true);

    const projectColumns = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'projects'`
    );
    const projectColumnNames = projectColumns.map((row) => row.column_name);
    expect(projectColumnNames).toContain("version_number");
    expect(projectColumnNames).toContain("version_label");
    expect(projectColumnNames).toContain("seeded_at");

    await client.close();
  });

  it("applies entity approval staging columns via the shared migration registry", async () => {
    const client = await createPostgresClient(url!);

    const memberColumns = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'dimension_members'`
    );
    expect(memberColumns.map((row) => row.column_name)).toContain("approval_status");

    const relationshipColumns = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'dimension_relationships'`
    );
    const relationshipColumnNames = relationshipColumns.map((row) => row.column_name);
    expect(relationshipColumnNames).toContain("approval_status");
    expect(relationshipColumnNames).toContain("original_parent_key");

    await client.close();
  });

  it("bootstraps automatically when createPostgresClient is called directly (no manual bootstrapPostgresSchema needed)", async () => {
    const client = await createPostgresClient(url!);
    // Re-running bootstrap explicitly must stay a no-op (idempotent) rather than error.
    await expect(bootstrapPostgresSchema(client)).resolves.not.toThrow();
    await client.close();
  });
});
