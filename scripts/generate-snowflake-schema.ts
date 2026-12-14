#!/usr/bin/env tsx
/**
 * Generates the Snowflake schema from the authoritative SQLite schema.
 *
 * The source of truth is a fresh in-memory SQLite database after schema.ts, evolveSchema and
 * every migration have run, so the Snowflake schema always matches what the app actually uses.
 *
 * Outputs (committed, reviewable):
 *   src/server/db/schema/snowflake.sql          - CREATE [HYBRID] TABLE DDL
 *   src/server/db/schema/snowflakeSchema.json   - table/column/key/FK metadata used at runtime
 *                                                 for cascade emulation and data migration
 *
 * Usage: npx tsx scripts/generate-snowflake-schema.ts
 *
 * Hybrid-table rules applied (see docs.snowflake.com/en/sql-reference/sql/create-hybrid-table):
 *   - FOREIGN KEYs support only NO ACTION and the FK column cannot be NULL, so a FK is declared only
 *     when the column is NOT NULL and both tables are hybrid. ON DELETE CASCADE / SET NULL are
 *     emulated by snowflakeClient using the metadata file.
 *   - UNIQUE treats NULLs as equal (SQLite treats them as distinct), so a unique key containing a
 *     nullable column is emitted as a plain secondary index to keep SQLite semantics.
 *   - A hybrid row is limited to 16 MB, so tables that store large JSON blobs are standard tables.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDatabase } from "../src/server/db/database";

type OnDelete = "CASCADE" | "SET NULL" | "NO ACTION" | "RESTRICT" | "SET DEFAULT";

export interface SnowflakeColumnMeta {
  name: string;
  sqliteType: string;
  snowflakeType: string;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

export interface SnowflakeForeignKeyMeta {
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: OnDelete;
  declared: boolean;
}

export interface SnowflakeTableMeta {
  name: string;
  kind: "hybrid" | "standard";
  columns: SnowflakeColumnMeta[];
  primaryKey: string[];
  uniqueKeys: string[][];
}

export interface SnowflakeSchemaMeta {
  generatedFrom: string;
  tables: SnowflakeTableMeta[];
  foreignKeys: SnowflakeForeignKeyMeta[];
  tableOrder: string[];
}

/** Tables that can hold whole-project payloads larger than the 16 MB hybrid row limit. */
const STANDARD_TABLES = new Set([
  "project_versions",
  "project_snapshots",
  "project_baselines",
  "vcs_commits",
  "generated_documents",
  "deployment_history",
  "release_packages",
  "report_runs",
  "validation_snapshots",
  "project_query_entries",
  "job_executions",
  "impact_analyses",
  "templates",
  "sync_queue",
  "onestream_fingerprints",
  "change_request_payloads"
]);

const MAX_VARCHAR = 134217728;

function snowflakeType(sqliteType: string, standard: boolean): string {
  const t = sqliteType.trim().toUpperCase();
  if (t.includes("INT")) return "NUMBER(38,0)";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB") || t.includes("NUMERIC")) return "FLOAT";
  if (t.includes("BOOL")) return "NUMBER(1,0)";
  return standard ? `VARCHAR(${MAX_VARCHAR})` : "VARCHAR";
}

/** Splits the body of a CREATE TABLE statement on top-level commas. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (body[i + 1] === quote) {
          current += body[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === "(") {
      depth++;
      current += ch;
    } else if (ch === ")") {
      depth--;
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function extractBalanced(text: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  throw new Error(`Unbalanced parentheses in: ${text}`);
}

/** Returns CHECK expressions keyed by column (column-level) plus table-level checks. */
function extractChecks(createSql: string): { byColumn: Map<string, string[]>; table: string[] } {
  const open = createSql.indexOf("(");
  const body = extractBalanced(createSql, open);
  const byColumn = new Map<string, string[]>();
  const table: string[] = [];
  for (const item of splitTopLevel(body)) {
    const upper = item.toUpperCase();
    const checkPositions: number[] = [];
    const re = /\bCHECK\s*\(/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(item))) checkPositions.push(m.index + m[0].length - 1);
    if (checkPositions.length === 0) continue;
    const expressions = checkPositions.map((pos) => extractBalanced(item, pos).trim());
    if (upper.startsWith("CHECK") || upper.startsWith("CONSTRAINT")) {
      table.push(...expressions);
    } else {
      const column = item.split(/\s+/)[0].replace(/["`[\]]/g, "");
      byColumn.set(column, [...(byColumn.get(column) ?? []), ...expressions]);
    }
  }
  return { byColumn, table };
}

function normalizeDefault(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^current_timestamp$/i.test(text)) return "CURRENT_TIMESTAMP()";
  return text;
}

function quoteIfNeeded(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name}"`;
}

function topologicalOrder(tables: string[], foreignKeys: SnowflakeForeignKeyMeta[]): string[] {
  const deps = new Map<string, Set<string>>(tables.map((t) => [t, new Set<string>()]));
  for (const fk of foreignKeys) {
    if (fk.refTable !== fk.table && deps.has(fk.table) && deps.has(fk.refTable)) {
      deps.get(fk.table)!.add(fk.refTable);
    }
  }
  const ordered: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (table: string) => {
    if (visited.has(table)) return;
    if (visiting.has(table)) throw new Error(`Foreign key cycle detected at ${table}`);
    visiting.add(table);
    for (const dep of [...deps.get(table)!].sort()) visit(dep);
    visiting.delete(table);
    visited.add(table);
    ordered.push(table);
  };
  for (const table of [...tables].sort()) visit(table);
  return ordered;
}

export function buildSnowflakeSchema(): { ddl: string; meta: SnowflakeSchemaMeta } {
  const db = createDatabase(":memory:");
  const tableRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string; sql: string }>;

  const tables: SnowflakeTableMeta[] = [];
  const foreignKeys: SnowflakeForeignKeyMeta[] = [];
  const indexesByTable = new Map<string, Array<{ name: string; columns: string[]; unique: boolean; origin: string }>>();

  for (const { name } of tableRows) {
    const standard = STANDARD_TABLES.has(name);
    const info = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{
      name: string; type: string; notnull: number; dflt_value: unknown; pk: number;
    }>;
    const columns: SnowflakeColumnMeta[] = info.map((col) => ({
      name: col.name,
      sqliteType: col.type,
      snowflakeType: snowflakeType(col.type, standard),
      notNull: col.notnull === 1 || col.pk > 0,
      defaultValue: normalizeDefault(col.dflt_value),
      primaryKey: col.pk > 0
    }));
    const primaryKey = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    if (primaryKey.length === 0) throw new Error(`Table ${name} has no primary key; hybrid tables require one`);

    const indexes: Array<{ name: string; columns: string[]; unique: boolean; origin: string }> = [];
    for (const idx of db.prepare(`PRAGMA index_list("${name}")`).all() as Array<{ name: string; unique: number; origin: string; partial: number }>) {
      if (idx.origin === "pk") continue;
      if (idx.partial) throw new Error(`Partial index ${idx.name} is not supported on Snowflake`);
      const cols = (db.prepare(`PRAGMA index_info("${idx.name}")`).all() as Array<{ name: string | null }>).map((c) => {
        if (!c.name) throw new Error(`Expression index ${idx.name} is not supported on Snowflake`);
        return c.name;
      });
      indexes.push({ name: idx.name, columns: cols, unique: idx.unique === 1, origin: idx.origin });
    }
    indexesByTable.set(name, indexes);

    const uniqueKeys = indexes.filter((i) => i.unique).map((i) => i.columns);
    tables.push({ name, kind: standard ? "standard" : "hybrid", columns, primaryKey, uniqueKeys });

    for (const fk of db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as Array<{ table: string; from: string; to: string | null; on_delete: string }>) {
      foreignKeys.push({
        table: name,
        column: fk.from,
        refTable: fk.table,
        refColumn: fk.to ?? "id",
        onDelete: (fk.on_delete || "NO ACTION").toUpperCase() as OnDelete,
        declared: false
      });
    }
  }

  const tableByName = new Map(tables.map((t) => [t.name, t]));
  for (const fk of foreignKeys) {
    const child = tableByName.get(fk.table);
    const parent = tableByName.get(fk.refTable);
    const column = child?.columns.find((c) => c.name === fk.column);
    const refIsKey = parent
      ? (parent.primaryKey.length === 1 && parent.primaryKey[0] === fk.refColumn)
        || parent.uniqueKeys.some((k) => k.length === 1 && k[0] === fk.refColumn)
      : false;
    fk.declared = Boolean(child && parent && column?.notNull && refIsKey
      && child.kind === "hybrid" && parent.kind === "hybrid" && fk.table !== fk.refTable);
  }

  const statements: string[] = [];
  const tableOrder = topologicalOrder(tables.map((t) => t.name), foreignKeys);
  for (const tableName of tableOrder) {
    const table = tableByName.get(tableName)!;
    const createSql = tableRows.find((r) => r.name === tableName)!.sql;
    const checks = extractChecks(createSql);
    const lines: string[] = [];
    for (const col of table.columns) {
      let line = `  ${quoteIfNeeded(col.name)} ${col.snowflakeType}`;
      if (col.defaultValue !== null) line += ` DEFAULT ${col.defaultValue}`;
      if (col.notNull) line += " NOT NULL";
      for (const expr of checks.byColumn.get(col.name) ?? []) line += ` CHECK (${expr})`;
      lines.push(line);
    }
    lines.push(`  PRIMARY KEY (${table.primaryKey.map(quoteIfNeeded).join(", ")})`);
    for (const expr of checks.table) lines.push(`  CHECK (${expr})`);

    const indexes = indexesByTable.get(tableName) ?? [];
    let uniqueCounter = 0;
    for (const idx of indexes) {
      const nullable = idx.columns.some((c) => !table.columns.find((col) => col.name === c)?.notNull);
      const cols = idx.columns.map(quoteIfNeeded).join(", ");
      if (idx.unique && !nullable) {
        uniqueCounter++;
        lines.push(`  CONSTRAINT uq_${tableName}_${uniqueCounter} UNIQUE (${cols})`);
      } else if (table.kind === "hybrid") {
        const indexName = idx.origin === "u" ? `ix_${tableName}_${idx.columns.join("_")}` : idx.name;
        lines.push(`  INDEX ${indexName.slice(0, 250)} (${cols})`);
      }
    }
    for (const fk of foreignKeys.filter((f) => f.table === tableName && f.declared)) {
      lines.push(`  FOREIGN KEY (${quoteIfNeeded(fk.column)}) REFERENCES ${fk.refTable}(${quoteIfNeeded(fk.refColumn)})`);
    }

    const keyword = table.kind === "hybrid" ? "HYBRID TABLE" : "TABLE";
    statements.push(`CREATE ${keyword} IF NOT EXISTS ${tableName} (\n${lines.join(",\n")}\n);`);
  }

  db.close();

  const header = [
    "-- GENERATED FILE - do not edit by hand.",
    "-- Source: fresh SQLite schema (schema.ts + evolveSchema + all migrations).",
    "-- Regenerate with: npx tsx scripts/generate-snowflake-schema.ts",
    `-- Tables: ${tables.length} (${tables.filter((t) => t.kind === "hybrid").length} hybrid, ${tables.filter((t) => t.kind === "standard").length} standard)`,
    `-- Foreign keys: ${foreignKeys.length} total, ${foreignKeys.filter((f) => f.declared).length} declared; the rest are enforced by snowflakeClient cascade emulation.`,
    ""
  ].join("\n");

  return {
    ddl: `${header}\n${statements.join("\n\n")}\n`,
    meta: { generatedFrom: "sqlite schema.ts + migrations", tables, foreignKeys, tableOrder }
  };
}

const isMain = process.argv[1] && /generate-snowflake-schema/.test(process.argv[1]);
if (isMain) {
  const { ddl, meta } = buildSnowflakeSchema();
  const outDir = join(process.cwd(), "src", "server", "db", "schema");
  writeFileSync(join(outDir, "snowflake.sql"), ddl);
  writeFileSync(join(outDir, "snowflakeSchema.json"), `${JSON.stringify(meta, null, 2)}\n`);
  const hybrid = meta.tables.filter((t) => t.kind === "hybrid").length;
  console.log(`Wrote snowflake.sql and snowflakeSchema.json: ${meta.tables.length} tables (${hybrid} hybrid, ${meta.tables.length - hybrid} standard), ${meta.foreignKeys.length} foreign keys (${meta.foreignKeys.filter((f) => f.declared).length} declared).`);
}
