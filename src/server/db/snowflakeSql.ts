/**
 * Pure SQL translation helpers that let the SQLite-dialect SQL used throughout the repositories
 * run unchanged against Snowflake hybrid tables. Kept free of I/O so it can be unit tested.
 *
 * Differences handled:
 *   - Backslashes in string literals: SQLite treats them literally, Snowflake as escapes.
 *   - LIKE: case-insensitive for ASCII in SQLite, case-sensitive in Snowflake -> ILIKE.
 *   - INSERT ... ON CONFLICT DO UPDATE/NOTHING, INSERT OR IGNORE/REPLACE -> MERGE.
 *   - CREATE INDEX / PRAGMA from migrations -> no-op (indexes live in snowflake.sql).
 *   - ON DELETE CASCADE / SET NULL -> explicit child-first statements (hybrid FKs only support
 *     NO ACTION, and FK columns cannot be NULL).
 *   - Multi-statement scripts are split, because Snowflake runs one statement per call.
 */

export interface SchemaColumn {
  name: string;
  notNull: boolean;
  primaryKey: boolean;
  snowflakeType: string;
}

export interface SchemaTable {
  name: string;
  kind: "hybrid" | "standard";
  columns: SchemaColumn[];
  primaryKey: string[];
  uniqueKeys: string[][];
}

export interface SchemaForeignKey {
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
  declared: boolean;
}

export interface SchemaMeta {
  tables: SchemaTable[];
  foreignKeys: SchemaForeignKey[];
  tableOrder: string[];
}

export interface SqlStatement {
  sql: string;
  params: unknown[];
}

const IDENT = "[A-Za-z_][A-Za-z0-9_]*";

/** Splits a script into statements on top-level semicolons, respecting quotes and comments. */
export function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (script[i + 1] === quote) current += script[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "-" && script[i + 1] === "-") {
      const end = script.indexOf("\n", i);
      i = end === -1 ? script.length : end;
      current += "\n";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

/**
 * Rewrites SQLite lexical differences in one pass outside/inside literals:
 * doubles backslashes inside single-quoted literals, and turns LIKE into ILIKE outside literals.
 */
export function rewriteLexical(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      i++;
      while (i < sql.length) {
        const c = sql[i];
        if (c === "'") {
          if (sql[i + 1] === "'") {
            out += "''";
            i += 2;
            continue;
          }
          out += c;
          i++;
          break;
        }
        out += c === "\\" ? "\\\\" : c;
        i++;
      }
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    const rest = sql.slice(i);
    const like = /^LIKE\b/i.exec(rest);
    const prev = i === 0 ? " " : sql[i - 1];
    if (like && !/[A-Za-z0-9_]/.test(prev)) {
      out += "ILIKE";
      i += 4;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Splits a comma-separated list at the top level (ignores commas inside parentheses/quotes). */
export function splitTopLevelList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (text[i + 1] === quote) current += text[++i];
        else quote = null;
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

function parseColumns(list: string): string[] {
  return splitTopLevelList(list).map((c) => c.replace(/["`]/g, "").trim());
}

function buildMerge(
  table: string,
  columns: string[],
  valueExprs: string[],
  keyColumns: string[],
  updateSet: string | null
): string {
  if (columns.length !== valueExprs.length) {
    throw new Error(`INSERT into ${table}: ${columns.length} columns but ${valueExprs.length} values`);
  }
  const using = columns.map((col, i) => `${valueExprs[i]} AS ${col}`).join(", ");
  const on = keyColumns.map((k) => `tgt.${k} = src.${k}`).join(" AND ");
  const insertCols = columns.join(", ");
  const insertVals = columns.map((c) => `src.${c}`).join(", ");
  const matched = updateSet ? ` WHEN MATCHED THEN UPDATE SET ${updateSet}` : "";
  return `MERGE INTO ${table} tgt USING (SELECT ${using}) src ON ${on}${matched} WHEN NOT MATCHED THEN INSERT (${insertCols}) VALUES (${insertVals})`;
}

const UPSERT_RE = new RegExp(
  `^\\s*INSERT\\s+INTO\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*VALUES\\s*\\(([\\s\\S]*)\\)\\s*ON\\s+CONFLICT\\s*\\(([^)]*)\\)\\s*DO\\s+(NOTHING|UPDATE\\s+SET\\s+([\\s\\S]*?))\\s*;?\\s*$`,
  "i"
);
const INSERT_OR_RE = new RegExp(
  `^\\s*INSERT\\s+OR\\s+(IGNORE|REPLACE)\\s+INTO\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*VALUES\\s*\\(([\\s\\S]*)\\)\\s*;?\\s*$`,
  "i"
);

/** Translates SQLite upsert forms to MERGE. Returns null when the statement is not an upsert. */
export function translateUpsert(sql: string, meta: SchemaMeta | null): string | null {
  const upsert = UPSERT_RE.exec(sql);
  if (upsert) {
    const [, table, colList, valueList, conflictList, action, setList] = upsert;
    const values = splitTopLevelList(valueList);
    if (/\)\s*,\s*\(/.test(valueList) && values.length !== parseColumns(colList).length) {
      throw new Error("Multi-row INSERT ... ON CONFLICT is not supported on Snowflake");
    }
    const updateSet = action.toUpperCase() === "NOTHING"
      ? null
      : setList.replace(/\bexcluded\s*\.\s*/gi, "src.");
    return buildMerge(table, parseColumns(colList), values, parseColumns(conflictList), updateSet);
  }
  const insertOr = INSERT_OR_RE.exec(sql);
  if (insertOr) {
    const [, mode, table, colList, valueList] = insertOr;
    const columns = parseColumns(colList);
    const tableMeta = meta?.tables.find((t) => t.name === table.toLowerCase());
    const keys = tableMeta?.primaryKey ?? ["id"];
    const updateSet = mode.toUpperCase() === "REPLACE"
      ? columns.filter((c) => !keys.includes(c)).map((c) => `${c} = src.${c}`).join(", ") || null
      : null;
    return buildMerge(table, columns, splitTopLevelList(valueList), keys, updateSet);
  }
  return null;
}

/** Statements that are SQLite-only or already satisfied by snowflake.sql. */
export function isNoOpStatement(sql: string, meta: SchemaMeta | null): boolean {
  const trimmed = sql.trim();
  if (/^PRAGMA\b/i.test(trimmed)) return true;
  if (/^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(trimmed)) return true;
  if (/^(DROP\s+INDEX|REINDEX|VACUUM|ANALYZE)\b/i.test(trimmed)) return true;
  const create = new RegExp(`^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+(${IDENT})`, "i").exec(trimmed);
  if (create && meta?.tables.some((t) => t.name === create[1].toLowerCase())) return true;
  return false;
}

const SIMPLE_INSERT_RE = new RegExp(
  `^\\s*INSERT\\s+INTO\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*VALUES\\s*\\(\\s*\\?(?:\\s*,\\s*\\?)*\\s*\\)\\s*;?\\s*$`,
  "i"
);

/** Returns the target table when the statement is a single-row, all-placeholder INSERT (batchable). */
export function batchableInsertTable(sql: string): string | null {
  const match = SIMPLE_INSERT_RE.exec(sql);
  return match ? match[1].toLowerCase() : null;
}

const DELETE_RE = new RegExp(`^\\s*DELETE\\s+FROM\\s+(${IDENT})(?:\\s+WHERE\\s+([\\s\\S]+?))?\\s*;?\\s*$`, "i");

export function parseDelete(sql: string): { table: string; where: string | null } | null {
  const match = DELETE_RE.exec(sql);
  if (!match) return null;
  return { table: match[1].toLowerCase(), where: match[2]?.trim() || null };
}

/**
 * Builds the child-first statements needed to emulate ON DELETE CASCADE / SET NULL before
 * `DELETE FROM table WHERE where` runs. NO ACTION children that are not enforced by Snowflake
 * produce a guard query (expectZero) so the delete fails like SQLite's foreign key check.
 */
export function buildCascadePlan(
  meta: SchemaMeta,
  table: string,
  where: string | null,
  params: unknown[]
): { statements: SqlStatement[]; guards: SqlStatement[] } {
  const statements: SqlStatement[] = [];
  const guards: SqlStatement[] = [];
  const childrenOf = new Map<string, SchemaForeignKey[]>();
  for (const fk of meta.foreignKeys) {
    if (fk.table === fk.refTable) continue;
    childrenOf.set(fk.refTable, [...(childrenOf.get(fk.refTable) ?? []), fk]);
  }

  const visit = (parent: string, parentFilter: string, filterParams: unknown[], path: Set<string>) => {
    for (const fk of childrenOf.get(parent) ?? []) {
      if (path.has(fk.table)) continue;
      const selector = `${fk.column} IN (SELECT ${fk.refColumn} FROM ${parent} WHERE ${parentFilter})`;
      if (fk.onDelete === "CASCADE") {
        visit(fk.table, selector, filterParams, new Set([...path, fk.table]));
        statements.push({ sql: `DELETE FROM ${fk.table} WHERE ${selector}`, params: filterParams });
      } else if (fk.onDelete === "SET NULL") {
        statements.push({ sql: `UPDATE ${fk.table} SET ${fk.column} = NULL WHERE ${selector}`, params: filterParams });
      } else if (!fk.declared) {
        guards.push({ sql: `SELECT COUNT(*) AS n FROM ${fk.table} WHERE ${selector}`, params: filterParams });
      }
    }
  };

  visit(table, where ?? "1 = 1", params, new Set([table]));
  return { statements, guards };
}

export function hasDependents(meta: SchemaMeta, table: string): boolean {
  return meta.foreignKeys.some((fk) => fk.refTable === table && fk.table !== table);
}

/** Converts JS values to types Snowflake binds accept while matching SQLite storage. */
export function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

/** Lowercases Snowflake's upper-case result keys so rows match SQLite's snake_case names. */
export function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) out[key.toLowerCase()] = value;
  return out;
}

/** Bound string values above this size are split; Snowflake rejects single binds near 16 MB. */
export const LARGE_PARAM_CHUNK = 8_000_000;

/**
 * Rewrites `?` placeholders whose bound string exceeds LARGE_PARAM_CHUNK into `(? || ? || ...)`,
 * so payloads such as 50+ MB project snapshots can be written to standard VARCHAR(128MB) columns.
 * Returns the input unchanged when no parameter is large.
 */
export function expandLargeParams(sql: string, params: unknown[]): SqlStatement {
  if (!params.some((p) => typeof p === "string" && p.length > LARGE_PARAM_CHUNK)) return { sql, params };
  let out = "";
  const outParams: unknown[] = [];
  let index = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) out += sql[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch !== "?") {
      out += ch;
      continue;
    }
    const value = params[index++];
    if (typeof value === "string" && value.length > LARGE_PARAM_CHUNK) {
      const pieces: string[] = [];
      for (let start = 0; start < value.length; start += LARGE_PARAM_CHUNK) {
        pieces.push(value.slice(start, start + LARGE_PARAM_CHUNK));
      }
      out += `(${pieces.map(() => "?").join(" || ")})`;
      outParams.push(...pieces);
    } else {
      out += "?";
      outParams.push(value);
    }
  }
  if (index !== params.length) {
    throw new Error(`SQL placeholder count (${index}) does not match parameter count (${params.length})`);
  }
  return { sql: out, params: outParams };
}

/**
 * Plans an INSERT whose large string values are written in LARGE_PARAM_CHUNK pieces: the row is
 * inserted with each large column's first piece, then the remaining pieces are appended with
 * `UPDATE ... SET col = col || ?` keyed on the primary key. Keeps every request small, which avoids
 * timeouts when uploading 50+ MB payloads over slow links. Returns null when not applicable.
 */
export function planChunkedInsert(sql: string, params: unknown[], meta: SchemaMeta | null): SqlStatement[] | null {
  if (!params.some((p) => typeof p === "string" && p.length > LARGE_PARAM_CHUNK)) return null;
  const match = new RegExp(`^\\s*INSERT\\s+INTO\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*VALUES\\s*\\(([\\s\\S]*)\\)\\s*;?\\s*$`, "i").exec(sql);
  if (!match) return null;
  const [, table, colList, valueList] = match;
  const columns = parseColumns(colList);
  const values = splitTopLevelList(valueList);
  if (values.length !== columns.length || values.some((v) => v !== "?")) return null;
  const pk = meta?.tables.find((t) => t.name === table.toLowerCase())?.primaryKey ?? ["id"];
  if (!pk.every((k) => columns.includes(k))) return null;

  const firstParams = [...params];
  const appends: SqlStatement[] = [];
  const keyParams = pk.map((k) => params[columns.indexOf(k)]);
  const where = pk.map((k) => `${k} = ?`).join(" AND ");
  columns.forEach((column, i) => {
    const value = params[i];
    if (typeof value !== "string" || value.length <= LARGE_PARAM_CHUNK) return;
    firstParams[i] = value.slice(0, LARGE_PARAM_CHUNK);
    for (let start = LARGE_PARAM_CHUNK; start < value.length; start += LARGE_PARAM_CHUNK) {
      appends.push({
        sql: `UPDATE ${table} SET ${column} = ${column} || ? WHERE ${where}`,
        params: [value.slice(start, start + LARGE_PARAM_CHUNK), ...keyParams]
      });
    }
  });
  return [{ sql, params: firstParams }, ...appends];
}

/** Full statement translation pipeline (excluding cascade/batching, which need execution). */
export function translateStatement(sql: string, meta: SchemaMeta | null): string | null {
  if (isNoOpStatement(sql, meta)) return null;
  const lexical = rewriteLexical(sql.trim().replace(/;\s*$/, ""));
  return translateUpsert(lexical, meta) ?? lexical;
}
