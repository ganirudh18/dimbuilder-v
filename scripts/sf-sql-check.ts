// Ad-hoc check of SQL against DIMBUILDER_APP.APP through the app's own Snowflake client (read-only).
// Usage: npx tsx --env-file=.env scripts/sf-sql-check.ts
import { loadAppConfig } from "../src/server/config/loadAppConfig";
import { createSnowflakeClient } from "../src/server/db/snowflakeClient";

const checks: Array<{ name: string; sql: string; params: unknown[] }> = [
  {
    name: "query sessions list (GROUP BY all cols + LIMIT/OFFSET binds)",
    sql: `SELECT s.id, s.project_id, s.user_id, s.title, s.created_at, s.updated_at, s.expires_at, COUNT(e.id) AS entry_count
          FROM project_query_sessions s LEFT JOIN project_query_entries e ON e.session_id = s.id
          WHERE s.project_id = ? AND s.user_id = ?
          GROUP BY s.id, s.project_id, s.user_id, s.title, s.created_at, s.updated_at, s.expires_at
          ORDER BY s.updated_at DESC LIMIT ? OFFSET ?`,
    params: ["Y5br2BxbtKyFABdI1iJBr", "system", 50, 0]
  },
  {
    name: "query session by legacy id",
    sql: `SELECT s.id, s.project_id, s.user_id, s.title, s.created_at, s.updated_at, s.expires_at, COUNT(e.id) AS entry_count
          FROM project_query_sessions s LEFT JOIN project_query_entries e ON e.session_id = s.id
          WHERE s.project_id = ? AND s.user_id = ? AND s.legacy_id = ?
          GROUP BY s.id, s.project_id, s.user_id, s.title, s.created_at, s.updated_at, s.expires_at`,
    params: ["Y5br2BxbtKyFABdI1iJBr", "system", "x"]
  },
  {
    name: "health snapshot average",
    sql: "SELECT AVG(quality_score) AS avg_score, COUNT(*) AS n FROM metadata_health_snapshots WHERE project_id = ?",
    params: ["Y5br2BxbtKyFABdI1iJBr"]
  },
  {
    name: "version summaries (no snapshot_json)",
    sql: "SELECT id, project_id, version_number, version_label, source_file_name, seeded_at, created_by, description, summary_json FROM project_versions WHERE project_id = ? ORDER BY version_number DESC",
    params: ["Y5br2BxbtKyFABdI1iJBr"]
  },
  {
    name: "audit log LIMIT bind",
    sql: "SELECT id, action, created_at FROM audit_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
    params: ["Y5br2BxbtKyFABdI1iJBr", 100]
  }
];

const config = loadAppConfig();
const client = await createSnowflakeClient(config.database!.snowflake!, 2, { skipBootstrap: true });
let failed = 0;
for (const check of checks.filter((c) => !process.argv[2] || c.name.includes(process.argv[2]))) {
  const started = Date.now();
  try {
    const rows = await client.query(check.sql, check.params);
    console.log(`OK   ${check.name}: ${rows.length} rows in ${Date.now() - started}ms`, rows[0] ? Object.keys(rows[0]).join(",") : "");
  } catch (error) {
    failed++;
    console.log(`FAIL ${check.name}: ${(error as Error).message.split("\n")[0]}`);
  }
}
await client.close();
process.exit(failed ? 1 : 0);
