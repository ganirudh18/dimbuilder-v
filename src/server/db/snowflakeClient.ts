import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SnowflakeDatabaseConfig } from "../../shared/appConfigTypes";
import type { DbClient } from "./dbClient";
import { bootstrapSnowflakeSchema, type RawSnowflakeExec } from "./bootstrapSnowflakeSchema";
import {
  batchableInsertTable,
  buildCascadePlan,
  expandLargeParams,
  hasDependents,
  normalizeParam,
  normalizeRow,
  parseDelete,
  planChunkedInsert,
  splitStatements,
  translateStatement,
  type SchemaMeta
} from "./snowflakeSql";

/**
 * DbClient for Snowflake hybrid tables.
 *
 * Semantics kept identical to the SQLite client the repositories were written against:
 *   - Nested transaction() calls join the outer transaction (Snowflake has no savepoints).
 *   - Any statement issued while a transaction is open in the same async call chain runs on that
 *     transaction's connection, even when issued through the outer (non-tx) client. This matches
 *     SQLite's single-connection behaviour, which several call sites rely on.
 *   - ON DELETE CASCADE / SET NULL are emulated child-first from snowflakeSchema.json.
 *   - Consecutive identical single-row INSERTs inside a transaction are sent as one array-bound
 *     batch (flushed before any other statement and before COMMIT) to avoid one round trip per row.
 *   - Result rows use lower-case keys, booleans are stored as NUMBER(1,0) 0/1.
 */

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const snowflake = require("snowflake-sdk") as any;

const SPCS_TOKEN_PATH = "/snowflake/session/token";
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const MAX_BINDS_PER_BATCH = 50_000;
const DEFAULT_POOL_SIZE = 4;
/** Client-side ceiling per statement; protects against hung sockets (sleep, VPN drops). */
const STATEMENT_TIMEOUT_MS = Math.max(30, Number(process.env.SNOWFLAKE_STATEMENT_TIMEOUT_SECONDS) || 600) * 1000;
/**
 * Read-result cache lifetime. Every write issued through this client clears the cache, so the TTL
 * only bounds staleness from writers outside this process (manual SQL, migrations). 0 disables it.
 */
const READ_CACHE_TTL_MS = Math.max(0, Number(process.env.SNOWFLAKE_READ_CACHE_TTL_MS ?? 20_000));
/** Upper bound on cached rows across all entries (a large project's member list is ~35k rows). */
const READ_CACHE_MAX_ROWS = Math.max(0, Number(process.env.SNOWFLAKE_READ_CACHE_MAX_ROWS ?? 200_000));
const READ_STATEMENT_RE = /^\s*(SELECT|WITH)\b/i;

const schemaMetaPath = join(fileURLToPath(new URL(".", import.meta.url)), "schema", "snowflakeSchema.json");

let sdkConfigured = false;

interface SfConnection {
  isUp(): boolean;
  connect(cb: (err: Error | undefined, conn: SfConnection) => void): void;
  execute(options: {
    sqlText: string;
    binds?: unknown[] | unknown[][];
    complete: (err: (Error & { code?: string | number }) | undefined, stmt: { getNumUpdatedRows(): number | undefined }, rows: Record<string, unknown>[] | undefined) => void;
  }): void;
  destroy(cb: (err: Error | undefined) => void): void;
}

interface ExecResult {
  rows: Record<string, unknown>[];
  changes: number;
}

interface PendingBatch {
  sql: string;
  rows: unknown[][];
  columnCount: number;
}

interface TxContext {
  conn: SfConnection;
  batch: PendingBatch | null;
}

interface CachedRead {
  generation: number;
  expiresAt: number;
  rows: Record<string, unknown>[];
}

/**
 * Shares identical concurrent reads and briefly caches their results. Any write (or transaction)
 * bumps the generation before it starts and again when it finishes, which drops every cached entry
 * and stops reads that overlapped the write from being stored.
 */
class ReadCache {
  private generation = 0;
  private entries = new Map<string, CachedRead>();
  private cachedRows = 0;
  private inflight = new Map<string, { generation: number; promise: Promise<ExecResult> }>();

  invalidate(): void {
    this.generation++;
    this.entries.clear();
    this.cachedRows = 0;
  }

  async read(key: string, load: () => Promise<ExecResult>): Promise<ExecResult> {
    const generation = this.generation;
    const hit = this.entries.get(key);
    if (hit && hit.generation === generation && hit.expiresAt > Date.now()) {
      return { rows: hit.rows.slice(), changes: 0 };
    }
    const pending = this.inflight.get(key);
    if (pending && pending.generation === generation) {
      const shared = await pending.promise;
      return { rows: shared.rows.slice(), changes: 0 };
    }

    const promise = load();
    this.inflight.set(key, { generation, promise });
    try {
      const result = await promise;
      if (READ_CACHE_TTL_MS > 0 && this.generation === generation && result.rows.length <= READ_CACHE_MAX_ROWS) {
        this.store(key, { generation, expiresAt: Date.now() + READ_CACHE_TTL_MS, rows: result.rows });
      }
      return { rows: result.rows.slice(), changes: result.changes };
    } finally {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    }
  }

  private store(key: string, entry: CachedRead): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.cachedRows -= previous.rows.length;
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    this.cachedRows += entry.rows.length;
    // Evict oldest first (Map preserves insertion order).
    for (const [oldKey, old] of this.entries) {
      if (this.cachedRows <= READ_CACHE_MAX_ROWS && old.expiresAt > Date.now()) break;
      if (oldKey === key) continue;
      this.entries.delete(oldKey);
      this.cachedRows -= old.rows.length;
    }
  }
}

function readCacheKey(sql: string, params: unknown[]): string {
  return params.length === 0 ? sql : `${sql}\u0000${JSON.stringify(params)}`;
}

export function loadSnowflakeSchemaMeta(): SchemaMeta {
  return JSON.parse(readFileSync(schemaMetaPath, "utf8")) as SchemaMeta;
}

function assertIdentifier(label: string, value: string | undefined): string {
  if (!value || !IDENTIFIER_RE.test(value)) {
    throw new Error(`Snowflake ${label} is required and must be a simple identifier (got ${value ? `"${value}"` : "nothing"}).`);
  }
  return value;
}

export function snowflakeConnectionOptions(config: SnowflakeDatabaseConfig): Record<string, unknown> {
  const database = assertIdentifier("database (SNOWFLAKE_DATABASE)", config.database);
  const schema = assertIdentifier("schema (SNOWFLAKE_SCHEMA)", config.schema);
  const warehouse = config.warehouse ? assertIdentifier("warehouse", config.warehouse) : undefined;
  const role = config.role ? assertIdentifier("role", config.role) : undefined;
  const base: Record<string, unknown> = {
    database,
    schema,
    ...(warehouse ? { warehouse } : {}),
    ...(role ? { role } : {}),
    clientSessionKeepAlive: true,
    application: "SR_OneStream_DimBuilder"
  };

  // Inside Snowpark Container Services: use the service OAuth token Snowflake mounts and rotates.
  if (existsSync(SPCS_TOKEN_PATH) && process.env.SNOWFLAKE_HOST) {
    return {
      ...base,
      account: process.env.SNOWFLAKE_ACCOUNT,
      host: process.env.SNOWFLAKE_HOST,
      authenticator: "OAUTH",
      token: readFileSync(SPCS_TOKEN_PATH, "utf8").trim()
    };
  }

  const account = config.account?.trim();
  const username = config.username?.trim();
  if (!account || !username) {
    throw new Error("SNOWFLAKE_ACCOUNT and SNOWFLAKE_USER are required outside Snowpark Container Services.");
  }
  if (config.token) {
    return { ...base, account, username, authenticator: "PROGRAMMATIC_ACCESS_TOKEN", token: config.token, ...(config.host ? { host: config.host } : {}) };
  }
  if (config.privateKeyPath) {
    return { ...base, account, username, authenticator: "SNOWFLAKE_JWT", privateKeyPath: config.privateKeyPath, ...(config.host ? { host: config.host } : {}) };
  }
  throw new Error("Set SNOWFLAKE_TOKEN (programmatic access token) or SNOWFLAKE_PRIVATE_KEY_PATH to connect to Snowflake.");
}

function connect(options: Record<string, unknown>): Promise<SfConnection> {
  if (!sdkConfigured) {
    snowflake.configure({ logLevel: process.env.SNOWFLAKE_SDK_LOG_LEVEL || "ERROR", additionalLogToConsole: false });
    sdkConfigured = true;
  }
  const connection = snowflake.createConnection(options) as SfConnection;
  return new Promise((resolve, reject) => {
    connection.connect((err) => (err ? reject(err) : resolve(connection)));
  });
}

function executeOn(conn: SfConnection, rawSqlText: string, rawBinds?: unknown[] | unknown[][]): Promise<ExecResult> {
  const isArrayBind = Array.isArray(rawBinds?.[0]);
  const expanded = rawBinds && !isArrayBind ? expandLargeParams(rawSqlText, rawBinds as unknown[]) : null;
  const sqlText = expanded ? expanded.sql : rawSqlText;
  const binds = expanded ? expanded.params : rawBinds;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // The socket may be dead (laptop sleep, network drop); never reuse this connection.
      conn.destroy(() => undefined);
      reject(new Error(`Snowflake statement timed out after ${STATEMENT_TIMEOUT_MS / 1000}s (connection terminated)\nSQL: ${sqlText.slice(0, 500)}`));
    }, STATEMENT_TIMEOUT_MS);
    timer.unref?.();
    conn.execute({
      sqlText,
      ...(binds && binds.length > 0 ? { binds } : {}),
      complete: (err, stmt, rows) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          const wrapped = new Error(`${err.message}\nSQL: ${sqlText.slice(0, 2000)}`) as Error & { code?: unknown; cause?: unknown };
          wrapped.code = err.code;
          wrapped.cause = err;
          reject(wrapped);
          return;
        }
        resolve({
          rows: (rows ?? []).map(normalizeRow),
          changes: Number(stmt?.getNumUpdatedRows?.() ?? 0)
        });
      }
    });
  });
}

function isConnectionError(error: unknown): boolean {
  const text = String((error as Error)?.message ?? error);
  return /not (been )?established|terminated connection|timed out|connection.*(terminated|closed|lost)|session.*(expired|no longer exists)|authentication token has expired|390114|390111|ECONNRESET|ETIMEDOUT|socket hang up/i.test(text);
}

class ConnectionPool {
  private idle: SfConnection[] = [];
  private total = 0;
  private waiters: Array<(conn: SfConnection) => void> = [];

  constructor(
    private readonly options: () => Record<string, unknown>,
    private readonly size: number,
    private readonly initSession: (conn: SfConnection) => Promise<void>
  ) {}

  async acquire(): Promise<SfConnection> {
    while (this.idle.length > 0) {
      const conn = this.idle.pop()!;
      if (conn.isUp()) return conn;
      this.total--;
    }
    if (this.total < this.size) {
      this.total++;
      try {
        const conn = await connect(this.options());
        await this.initSession(conn);
        return conn;
      } catch (error) {
        this.total--;
        throw error;
      }
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(conn: SfConnection): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(conn);
      return;
    }
    this.idle.push(conn);
  }

  discard(conn: SfConnection): void {
    this.total--;
    conn.destroy(() => undefined);
    const waiter = this.waiters.shift();
    if (waiter) {
      void this.acquire().then(waiter);
    }
  }

  async closeAll(): Promise<void> {
    const conns = this.idle.splice(0);
    this.total -= conns.length;
    await Promise.all(conns.map((c) => new Promise<void>((resolve) => c.destroy(() => resolve()))));
  }
}

export interface SnowflakeClientOptions {
  /** Skip schema bootstrap/migrations/seeds (used by the data migration script and tests). */
  skipBootstrap?: boolean;
}

export async function createSnowflakeClient(
  config: SnowflakeDatabaseConfig,
  poolMax?: number,
  clientOptions: SnowflakeClientOptions = {}
): Promise<SnowflakeDbClient> {
  const meta = loadSnowflakeSchemaMeta();
  const database = assertIdentifier("database (SNOWFLAKE_DATABASE)", config.database);
  const schema = assertIdentifier("schema (SNOWFLAKE_SCHEMA)", config.schema);
  const als = new AsyncLocalStorage<TxContext>();
  const readCache = new ReadCache();
  let schemaEnsured = false;

  const initSession = async (conn: SfConnection) => {
    if (!schemaEnsured) {
      await executeOn(conn, `CREATE SCHEMA IF NOT EXISTS ${database}.${schema}`);
      schemaEnsured = true;
    }
    await executeOn(conn, `USE SCHEMA ${database}.${schema}`);
    // SQLite sorts NULLs as the smallest value; match it. Fail fast instead of the 12h default lock wait.
    await executeOn(conn, `ALTER SESSION SET DEFAULT_NULL_ORDERING = 'FIRST', LOCK_TIMEOUT = 120, AUTOCOMMIT = TRUE, STATEMENT_TIMEOUT_IN_SECONDS = ${Math.ceil(STATEMENT_TIMEOUT_MS / 1000)}`);
  };

  const pool = new ConnectionPool(
    () => snowflakeConnectionOptions(config),
    Math.max(1, Math.min(poolMax ?? DEFAULT_POOL_SIZE, 16)),
    initSession
  );

  async function withConnection<T>(work: (conn: SfConnection) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const conn = await pool.acquire();
      try {
        const result = await work(conn);
        pool.release(conn);
        return result;
      } catch (error) {
        if (attempt === 0 && (isConnectionError(error) || !conn.isUp())) {
          pool.discard(conn);
          continue;
        }
        if (conn.isUp()) pool.release(conn);
        else pool.discard(conn);
        throw error;
      }
    }
  }

  async function flushBatch(ctx: TxContext): Promise<void> {
    const batch = ctx.batch;
    if (!batch) return;
    ctx.batch = null;
    const rowsPerChunk = Math.max(1, Math.floor(MAX_BINDS_PER_BATCH / Math.max(1, batch.columnCount)));
    for (let i = 0; i < batch.rows.length; i += rowsPerChunk) {
      const chunk = batch.rows.slice(i, i + rowsPerChunk);
      if (chunk.length === 1) await executeOn(ctx.conn, batch.sql, chunk[0]);
      else await executeOn(ctx.conn, batch.sql, chunk);
    }
  }

  async function runInTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const existing = als.getStore();
    if (existing) return fn(client);

    const conn = await pool.acquire();
    const ctx: TxContext = { conn, batch: null };
    let healthy = true;
    readCache.invalidate();
    try {
      await executeOn(conn, "BEGIN");
      const result = await als.run(ctx, async () => {
        const value = await fn(client);
        await flushBatch(ctx);
        return value;
      });
      await executeOn(conn, "COMMIT");
      return result;
    } catch (error) {
      ctx.batch = null;
      try {
        await executeOn(conn, "ROLLBACK");
      } catch {
        healthy = false;
      }
      throw error;
    } finally {
      readCache.invalidate();
      if (healthy && conn.isUp()) pool.release(conn);
      else pool.discard(conn);
    }
  }

  /** Executes one already-split statement with routing, batching and cascade emulation. */
  async function executeStatement(rawSql: string, rawParams: unknown[]): Promise<ExecResult> {
    const sql = translateStatement(rawSql, meta);
    if (sql === null) return { rows: [], changes: 0 };
    const params = rawParams.map(normalizeParam);

    const del = parseDelete(sql);
    if (del && hasDependents(meta, del.table)) {
      return runInTransaction(async () => {
        const ctx = als.getStore()!;
        await flushBatch(ctx);
        const plan = buildCascadePlan(meta, del.table, del.where, params);
        // One probe round trip: count affected rows for every cascade step and guard, then run
        // only the steps that touch data. Counts are taken before any delete, which is correct
        // because each step's selector is expressed against the still-present parent rows.
        const probes = [
          ...plan.guards.map((g) => ({ kind: "guard" as const, statement: g, countSql: g.sql })),
          ...plan.statements.map((s) => ({
            kind: "step" as const,
            statement: s,
            countSql: s.sql
              .replace(/^DELETE FROM (\w+) WHERE /i, "SELECT COUNT(*) AS n FROM $1 WHERE ")
              .replace(/^UPDATE (\w+) SET \w+ = NULL WHERE /i, "SELECT COUNT(*) AS n FROM $1 WHERE ")
          }))
        ];
        let counts: number[] = [];
        if (probes.length > 0) {
          const unionSql = probes.map((p, i) => `SELECT ${i} AS i, (${p.countSql}) AS n`).join(" UNION ALL ");
          const { rows } = await executeOn(ctx.conn, unionSql, probes.flatMap((p) => p.statement.params));
          counts = probes.map((_, i) => Number(rows.find((r) => Number(r.i) === i)?.n ?? 0));
        }
        probes.forEach((p, i) => {
          if (p.kind === "guard" && counts[i] > 0) throw new Error("FOREIGN KEY constraint failed");
        });
        for (let i = 0; i < probes.length; i++) {
          if (probes[i].kind === "step" && counts[i] > 0) {
            await executeOn(ctx.conn, probes[i].statement.sql, probes[i].statement.params);
          }
        }
        return executeOn(ctx.conn, sql, params);
      }) as Promise<ExecResult>;
    }

    const ctx = als.getStore();
    const chunked = planChunkedInsert(sql, params, meta);
    if (chunked) {
      return runInTransaction(async () => {
        const tx = als.getStore()!;
        await flushBatch(tx);
        let first: ExecResult | null = null;
        for (const step of chunked) {
          const result = await executeOn(tx.conn, step.sql, step.params);
          first ??= result;
        }
        return first!;
      }) as Promise<ExecResult>;
    }
    if (ctx) {
      if (batchableInsertTable(sql) && params.length > 0 && !params.some((p) => typeof p === "string" && p.length > 1_000_000)) {
        if (ctx.batch && ctx.batch.sql !== sql) await flushBatch(ctx);
        if (!ctx.batch) ctx.batch = { sql, rows: [], columnCount: params.length };
        ctx.batch.rows.push(params);
        return { rows: [], changes: 1 };
      }
      await flushBatch(ctx);
      return executeOn(ctx.conn, sql, params);
    }
    if (READ_STATEMENT_RE.test(sql)) {
      return readCache.read(readCacheKey(sql, params), () => withConnection((conn) => executeOn(conn, sql, params)));
    }
    readCache.invalidate();
    try {
      return await withConnection((conn) => executeOn(conn, sql, params));
    } finally {
      readCache.invalidate();
    }
  }

  async function execute(sql: string, params: unknown[] = []): Promise<ExecResult> {
    if (params.length === 0) {
      const statements = splitStatements(sql);
      if (statements.length > 1) {
        let last: ExecResult = { rows: [], changes: 0 };
        for (const statement of statements) last = await executeStatement(statement, []);
        return last;
      }
    }
    return executeStatement(sql, params);
  }

  const client: DbClient = {
    dialect: "snowflake",

    async exec(sql: string, params: unknown[] = []): Promise<void> {
      await execute(sql, params);
    },

    async run(sql: string, params: unknown[] = []): Promise<unknown> {
      const result = await execute(sql, params);
      return { changes: result.changes, rowCount: result.changes };
    },

    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      return (await execute(sql, params)).rows as T[];
    },

    async queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      return ((await execute(sql, params)).rows[0] ?? null) as T | null;
    },

    transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      return runInTransaction(fn);
    },

    async close(): Promise<void> {
      await pool.closeAll();
    }
  };

  const rawExec: RawSnowflakeExec = async (sql: string) => {
    readCache.invalidate();
    const ctx = als.getStore();
    if (ctx) {
      await flushBatch(ctx);
      return (await executeOn(ctx.conn, sql)).rows;
    }
    try {
      return (await withConnection((conn) => executeOn(conn, sql))).rows;
    } finally {
      readCache.invalidate();
    }
  };

  if (!clientOptions.skipBootstrap) {
    await bootstrapSnowflakeSchema(client, rawExec);
  }

  return Object.assign(client, { rawExec });
}

/** Snowflake client plus an untranslated executor for DDL and administrative scripts. */
export type SnowflakeDbClient = DbClient & { rawExec: RawSnowflakeExec };
