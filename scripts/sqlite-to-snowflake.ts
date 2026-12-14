#!/usr/bin/env tsx
/**
 * Copies every row from a SQLite DimBuilder database into the Snowflake hybrid-table schema and
 * verifies the result.
 *
 * Usage:
 *   npx tsx scripts/sqlite-to-snowflake.ts --sqlite data/app.db [--truncate] [--verify-only] [--tables a,b]
 *
 * Connection settings come from the same environment variables as the app (see .env.example):
 *   SNOWFLAKE_ACCOUNT, SNOWFLAKE_USER, SNOWFLAKE_TOKEN | SNOWFLAKE_PRIVATE_KEY_PATH,
 *   SNOWFLAKE_ROLE, SNOWFLAKE_WAREHOUSE, SNOWFLAKE_DATABASE, SNOWFLAKE_SCHEMA
 *
 * Safety:
 *   - The source database is never opened for writing: app.db (+ -wal/-shm) is copied to a temp
 *     directory and checkpointed there, so a running dev server is not affected.
 *   - Tables are loaded parent-first in one transaction each; a failure rolls back that table only.
 *   - Re-runnable: tables whose Snowflake row count already matches are skipped. Use --truncate to
 *     reload everything (deletes child tables first, as TRUNCATE is blocked by foreign keys).
 *
 * Verification (exit code 1 on any mismatch): row counts, SUM(LENGTH(text)) and SUM(numeric) per
 * column, full-row equality for a random sample plus the largest rows, and a foreign key orphan scan.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadAppConfig } from "../src/server/config/loadAppConfig";
import { createMissingSnowflakeTables } from "../src/server/db/bootstrapSnowflakeSchema";
import { createSnowflakeClient, loadSnowflakeSchemaMeta, type SnowflakeDbClient } from "../src/server/db/snowflakeClient";
import type { SchemaTable } from "../src/server/db/snowflakeSql";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => {
    exec(sql: string): void;
    prepare(sql: string): { all(...v: unknown[]): Record<string, unknown>[]; get(...v: unknown[]): Record<string, unknown> | undefined; iterate(...v: unknown[]): IterableIterator<Record<string, unknown>> };
    close(): void;
  };
};

type SqliteDb = InstanceType<typeof DatabaseSync>;

interface Args {
  sqlite: string;
  truncate: boolean;
  verifyOnly: boolean;
  tables: string[] | null;
  sampleSize: number;
}

interface TableResult {
  table: string;
  kind: string;
  source: number;
  target: number;
  action: "copied" | "skipped" | "verified" | "missing-source";
  checksum: "ok" | "mismatch" | "n/a";
  sample: "ok" | "mismatch" | "n/a";
  notes: string[];
  seconds: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { sqlite: "data/app.db", truncate: false, verifyOnly: false, tables: null, sampleSize: 200 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sqlite") args.sqlite = argv[++i];
    else if (a === "--truncate") args.truncate = true;
    else if (a === "--verify-only") args.verifyOnly = true;
    else if (a === "--tables") args.tables = argv[++i].split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    else if (a === "--sample") args.sampleSize = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

/** Copies the SQLite file and its WAL sidecars to a temp dir and checkpoints the copy. */
function openSourceSnapshot(path: string): { db: SqliteDb; cleanup: () => void } {
  const source = resolve(path);
  if (!existsSync(source)) throw new Error(`SQLite database not found: ${source}`);
  const dir = mkdtempSync(join(tmpdir(), "dimbuilder-migrate-"));
  const target = join(dir, basename(source));
  copyFileSync(source, target);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(source + suffix)) copyFileSync(source + suffix, target + suffix);
  }
  const db = new DatabaseSync(target);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function sqliteTables(db: SqliteDb): Set<string> {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)));
}

function sqliteColumns(db: SqliteDb, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => String(r.name)));
}

function isNumericType(type: string): boolean {
  return /^(NUMBER|FLOAT)/i.test(type);
}

function normalizeValue(value: unknown, numeric: boolean): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return numeric ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return value;
}

function valuesEqual(a: unknown, b: unknown, numeric: boolean): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (numeric) return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(a)));
  return String(a) === String(b);
}

async function snowflakeCount(client: SnowflakeDbClient, table: string): Promise<number> {
  const row = await client.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row?.n ?? 0);
}

async function copyTable(client: SnowflakeDbClient, db: SqliteDb, table: SchemaTable, columns: string[], notes: string[]): Promise<number> {
  const numeric = new Map(table.columns.map((c) => [c.name, isNumericType(c.snowflakeType)]));
  const pk = table.primaryKey;
  const placeholders = columns.map(() => "?").join(", ");
  const insertSql = `INSERT INTO ${table.name} (${columns.join(", ")}) VALUES (${placeholders})`;
  const selectSql = `SELECT rowid AS __rowid, ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table.name}" ORDER BY rowid`;
  let copied = 0;
  let repairedKeys = 0;

  await client.transaction(async (tx) => {
    for (const row of db.prepare(selectSql).iterate()) {
      const params = columns.map((column) => {
        let value = normalizeValue(row[column], numeric.get(column) ?? false);
        if (value === null && pk.includes(column)) {
          // SQLite allows NULL in a TEXT PRIMARY KEY; Snowflake does not. Use a stable derived id.
          value = `migrated-${table.name}-${String(row.__rowid)}`;
          repairedKeys++;
        }
        return value;
      });
      await tx.exec(insertSql, params);
      copied++;
    }
  });

  if (repairedKeys > 0) notes.push(`${repairedKeys} NULL primary key(s) replaced with migrated-${table.name}-<rowid>`);
  return copied;
}

async function verifyChecksums(client: SnowflakeDbClient, db: SqliteDb, table: SchemaTable, columns: string[], notes: string[]): Promise<boolean> {
  const exprs = columns.map((c) => {
    const col = table.columns.find((x) => x.name === c)!;
    return isNumericType(col.snowflakeType) ? `SUM("${c}")` : `SUM(LENGTH("${c}"))`;
  });
  const sqliteRow = db.prepare(`SELECT ${exprs.map((e, i) => `${e} AS c${i}`).join(", ")} FROM "${table.name}"`).get() ?? {};
  const sfExprs = columns.map((c, i) => exprs[i].replace(`"${c}"`, c));
  const sfRow = (await client.queryOne<Record<string, unknown>>(`SELECT ${sfExprs.map((e, i) => `${e} AS c${i}`).join(", ")} FROM ${table.name}`)) ?? {};
  let ok = true;
  columns.forEach((c, i) => {
    const a = sqliteRow[`c${i}`] ?? null;
    const b = sfRow[`c${i}`] ?? null;
    const isPk = table.primaryKey.includes(c);
    if (!valuesEqual(a === null ? 0 : a, b === null ? 0 : b, true) && !isPk) {
      ok = false;
      notes.push(`checksum mismatch on ${c}: sqlite=${String(a)} snowflake=${String(b)}`);
    }
  });
  return ok;
}

async function verifySample(client: SnowflakeDbClient, db: SqliteDb, table: SchemaTable, columns: string[], sampleSize: number, notes: string[]): Promise<boolean> {
  if (table.primaryKey.length !== 1) return true;
  const pk = table.primaryKey[0];
  const textColumns = columns.filter((c) => !isNumericType(table.columns.find((x) => x.name === c)!.snowflakeType));
  const sizeExpr = textColumns.length ? textColumns.map((c) => `COALESCE(LENGTH("${c}"), 0)`).join(" + ") : "0";
  const sample = db.prepare(
    `SELECT * FROM (SELECT * FROM "${table.name}" WHERE "${pk}" IS NOT NULL ORDER BY RANDOM() LIMIT ${sampleSize})
     UNION SELECT * FROM (SELECT * FROM "${table.name}" WHERE "${pk}" IS NOT NULL ORDER BY ${sizeExpr} DESC LIMIT 5)`
  ).all();
  let ok = true;
  for (const source of sample) {
    const target = await client.queryOne<Record<string, unknown>>(`SELECT ${columns.join(", ")} FROM ${table.name} WHERE ${pk} = ?`, [source[pk]]);
    if (!target) {
      ok = false;
      notes.push(`row ${String(source[pk])} missing in Snowflake`);
      continue;
    }
    for (const c of columns) {
      const numeric = isNumericType(table.columns.find((x) => x.name === c)!.snowflakeType);
      if (!valuesEqual(normalizeValue(source[c], numeric), target[c], numeric)) {
        ok = false;
        notes.push(`row ${String(source[pk])} column ${c} differs`);
        break;
      }
    }
    if (notes.length > 20) break;
  }
  return ok;
}

async function orphanScan(client: SnowflakeDbClient): Promise<string[]> {
  const meta = loadSnowflakeSchemaMeta();
  const problems: string[] = [];
  for (const fk of meta.foreignKeys) {
    if (fk.declared) continue; // enforced by Snowflake
    const row = await client.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${fk.table} c WHERE c.${fk.column} IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM ${fk.refTable} p WHERE p.${fk.refColumn} = c.${fk.column})`
    );
    if (Number(row?.n ?? 0) > 0) problems.push(`${fk.table}.${fk.column} -> ${fk.refTable}: ${row?.n} orphan row(s)`);
  }
  return problems;
}

function report(results: TableResult[], orphans: string[], startedAt: Date): string {
  const lines = [
    `# SQLite to Snowflake migration report`,
    "",
    `Started: ${startedAt.toISOString()}  Finished: ${new Date().toISOString()}`,
    "",
    "| Table | Kind | Source rows | Snowflake rows | Action | Checksums | Sample | Seconds | Notes |",
    "|---|---|---|---|---|---|---|---|---|",
    ...results.map((r) => `| ${r.table} | ${r.kind} | ${r.source} | ${r.target} | ${r.action} | ${r.checksum} | ${r.sample} | ${r.seconds.toFixed(1)} | ${r.notes.join("; ").replace(/\|/g, "/")} |`),
    "",
    `Total source rows: ${results.reduce((s, r) => s + r.source, 0)}  Total Snowflake rows: ${results.reduce((s, r) => s + r.target, 0)}`,
    "",
    orphans.length ? `## Orphans\n${orphans.map((o) => `- ${o}`).join("\n")}` : "Foreign key orphan scan: none."
  ];
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const config = loadAppConfig();
  const sfConfig = config.database?.snowflake ?? {};
  console.log(`Source: ${resolve(args.sqlite)}`);
  console.log(`Target: ${sfConfig.database}.${sfConfig.schema} (warehouse ${sfConfig.warehouse ?? "default"})`);

  const { db, cleanup } = openSourceSnapshot(args.sqlite);
  const client = await createSnowflakeClient(sfConfig, 4, { skipBootstrap: true });
  const meta = loadSnowflakeSchemaMeta();
  const results: TableResult[] = [];
  let failed = false;

  try {
    const created = await createMissingSnowflakeTables(client.rawExec);
    if (created.length) console.log(`Created ${created.length} table(s) in Snowflake.`);

    const order = meta.tableOrder.filter((t) => !args.tables || args.tables.includes(t));
    const sourceTables = sqliteTables(db);

    if (args.truncate && !args.verifyOnly) {
      console.log("Clearing target tables (children first)...");
      for (const table of [...order].reverse()) await client.rawExec(`DELETE FROM ${table}`);
    }

    for (const tableName of order) {
      const table = meta.tables.find((t) => t.name === tableName)!;
      const started = Date.now();
      const notes: string[] = [];
      if (!sourceTables.has(tableName)) {
        results.push({ table: tableName, kind: table.kind, source: 0, target: await snowflakeCount(client, tableName), action: "missing-source", checksum: "n/a", sample: "n/a", notes: ["table not in SQLite file"], seconds: 0 });
        continue;
      }
      const srcCols = sqliteColumns(db, tableName);
      const columns = table.columns.map((c) => c.name).filter((c) => srcCols.has(c));
      const missing = table.columns.filter((c) => !srcCols.has(c.name)).map((c) => c.name);
      if (missing.length) notes.push(`columns absent in SQLite (use defaults): ${missing.join(", ")}`);
      const source = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${tableName}"`).get()?.n ?? 0);
      let target = await snowflakeCount(client, tableName);
      let action: TableResult["action"] = "verified";

      if (!args.verifyOnly) {
        if (target === source) {
          action = "skipped";
        } else if (target > 0) {
          throw new Error(`${tableName} already has ${target} rows (source ${source}). Re-run with --truncate to reload.`);
        } else if (source > 0) {
          process.stdout.write(`Copying ${tableName} (${source} rows)... `);
          await copyTable(client, db, table, columns, notes);
          target = await snowflakeCount(client, tableName);
          action = "copied";
          console.log(`${((Date.now() - started) / 1000).toFixed(1)}s`);
        } else {
          action = "skipped";
        }
      }

      const checksumOk = source === 0 ? true : await verifyChecksums(client, db, table, columns, notes);
      const sampleOk = source === 0 ? true : await verifySample(client, db, table, columns, args.sampleSize, notes);
      const countOk = target === source;
      if (!countOk) notes.push(`row count mismatch`);
      if (!countOk || !checksumOk || !sampleOk) failed = true;
      results.push({
        table: tableName, kind: table.kind, source, target, action,
        checksum: source === 0 ? "n/a" : checksumOk ? "ok" : "mismatch",
        sample: source === 0 ? "n/a" : sampleOk ? "ok" : "mismatch",
        notes, seconds: (Date.now() - started) / 1000
      });
    }

    const orphans = await orphanScan(client);
    if (orphans.length) failed = true;

    const markdown = report(results, orphans, startedAt);
    const reportDir = join(dirname(resolve(args.sqlite)));
    mkdirSync(reportDir, { recursive: true });
    const reportPath = join(reportDir, `migration-report-${startedAt.toISOString().replace(/[:.]/g, "-")}.md`);
    writeFileSync(reportPath, markdown);
    console.log("\n" + markdown);
    console.log(`\nReport written to ${reportPath}`);
    console.log(failed ? "\nRESULT: MISMATCHES FOUND" : "\nRESULT: ALL TABLES MATCH");
  } finally {
    await client.close();
    cleanup();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
