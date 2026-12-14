import type { DatabaseDriver, SnowflakeDatabaseConfig } from "../../shared/appConfigTypes";

export interface DbClient {
  dialect: "sqlite" | "postgres" | "snowflake";
  exec(sql: string, params?: unknown[]): Promise<void>;
  run(sql: string, params?: unknown[]): Promise<unknown>;
  query<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbConfig {
  driver?: DatabaseDriver;
  databaseUrl?: string;
  databaseFile?: string;
  poolMax?: number;
  snowflake?: SnowflakeDatabaseConfig;
}
