import type { AppConfig } from "../../shared/appConfigTypes";
import type { DbClient, DbConfig } from "./dbClient";
import { createPostgresClient } from "./postgresClient";
import { createSnowflakeClient } from "./snowflakeClient";
import { createSqliteClient } from "./sqliteClient";

export async function createDbClient(config: DbConfig): Promise<DbClient> {
  if (config.driver === "snowflake") {
    return createSnowflakeClient(config.snowflake ?? {}, config.poolMax);
  }
  if (config.driver === "postgres" || (config.driver === undefined && config.databaseUrl?.trim())) {
    if (!config.databaseUrl?.trim()) throw new Error("DATABASE_URL is required when database.driver is postgres.");
    return createPostgresClient(config.databaseUrl, config.poolMax);
  }
  return createSqliteClient(config.databaseFile ?? "data/app.db");
}

export function dbConfigFromAppConfig(appConfig: AppConfig): DbConfig {
  return {
    driver: appConfig.database?.driver,
    databaseUrl: appConfig.database?.url,
    poolMax: appConfig.database?.poolMax,
    databaseFile: appConfig.paths.databaseFile,
    snowflake: appConfig.database?.snowflake
  };
}
