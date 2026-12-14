import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { defaultAppConfig } from "../../shared/appConfigDefaults";
import type { AppConfig, DatabaseDriver, SnowflakeDatabaseConfig } from "../../shared/appConfigTypes";
import { mergeAppConfig, validateAppConfig } from "../../shared/appConfigValidation";

interface LoadAppConfigOptions {
  configFilePath?: string;
}

export function loadAppConfig(options: LoadAppConfigOptions = {}): AppConfig {
  const configFilePath = options.configFilePath ?? process.env.DIMBUILDER_CONFIG_FILE ?? "config/dimbuilder.yaml";
  const yamlConfig = existsSync(configFilePath)
    ? parse(readFileSync(configFilePath, "utf8")) ?? {}
    : {};
  const merged = mergeAppConfig(defaultAppConfig, yamlConfig);

  return validateAppConfig(applyEnvironmentOverrides(merged));
}

function applyEnvironmentOverrides(config: AppConfig): AppConfig {
  const exportMaxMembers = parseOptionalNonNegativeInt(process.env.EXPORT_MAX_MEMBERS);
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const databasePoolMax = parseOptionalPositiveInt(process.env.DATABASE_POOL_MAX);
  return {
    ...config,
    ...(exportMaxMembers !== undefined
      ? {
          operations: {
            uploadMaxMb: config.operations?.uploadMaxMb ?? 25,
            exportRetentionDays: config.operations?.exportRetentionDays ?? 30,
            artifactRetentionDays: config.operations?.artifactRetentionDays ?? 30,
            corsAllowLocalhostByDefault: config.operations?.corsAllowLocalhostByDefault ?? true,
            exportMaxMembers,
            appMode: config.operations?.appMode
          }
        }
      : {}),
    database: {
      ...config.database,
      ...(databaseUrl ? { url: databaseUrl } : {}),
      ...(databasePoolMax !== undefined ? { poolMax: databasePoolMax } : {}),
      ...(process.env.DB_DRIVER ? { driver: process.env.DB_DRIVER.trim().toLowerCase() as DatabaseDriver } : {}),
      snowflake: snowflakeOverrides(config.database?.snowflake)
    },
    paths: {
      ...config.paths,
      metadataDirectory: process.env.METADATA_DIRECTORY ?? config.paths.metadataDirectory,
      databaseFile: process.env.DATABASE_FILE ?? config.paths.databaseFile,
      // Scratch space for uploads; must be local disk (a Snowflake stage volume cannot be read
      // back immediately after a write).
      uploadsDirectory: process.env.UPLOADS_DIRECTORY ?? config.paths.uploadsDirectory
    },
    server: {
      ...config.server,
      host: process.env.HOST ?? config.server.host,
      port: resolveApiPort(config, process.env.PORT)
    },
    auth: {
      ...config.auth,
      enabled: process.env.AUTH_ENABLED ? process.env.AUTH_ENABLED === "true" : config.auth.enabled,
      ...(process.env.AUTH_STRATEGY ? { strategy: process.env.AUTH_STRATEGY.trim().toLowerCase() as AppConfig["auth"]["strategy"] } : {}),
      ...(process.env.APP_ADMINS !== undefined
        ? { snowflake: { ...config.auth.snowflake, admins: parseList(process.env.APP_ADMINS) } }
        : {}),
      username: process.env.AUTH_USERNAME ?? config.auth.username,
      password: process.env.AUTH_PASSWORD ?? config.auth.password,
      ...(process.env.JWT_SECRET ? { jwt: { ...config.auth.jwt, secret: process.env.JWT_SECRET } } : {})
    }
  };
}

function parseList(value: string): string[] {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

function snowflakeOverrides(base: SnowflakeDatabaseConfig | undefined): SnowflakeDatabaseConfig {
  const env = process.env;
  const pick = (value: string | undefined, fallback: string | undefined) => value?.trim() || fallback;
  return {
    ...base,
    account: pick(env.SNOWFLAKE_ACCOUNT, base?.account),
    username: pick(env.SNOWFLAKE_USER, base?.username),
    token: pick(env.SNOWFLAKE_TOKEN, base?.token),
    privateKeyPath: pick(env.SNOWFLAKE_PRIVATE_KEY_PATH, base?.privateKeyPath),
    role: pick(env.SNOWFLAKE_ROLE, base?.role),
    warehouse: pick(env.SNOWFLAKE_WAREHOUSE, base?.warehouse),
    database: pick(env.SNOWFLAKE_DATABASE, base?.database),
    schema: pick(env.SNOWFLAKE_SCHEMA, base?.schema),
    host: pick(env.SNOWFLAKE_HOST, base?.host)
  };
}

function resolveApiPort(config: AppConfig, portEnv: string | undefined): number {
  const configured = portEnv ? Number(portEnv) : config.server.port;
  if (!Number.isFinite(configured) || configured <= 0) {
    return config.server.port;
  }
  // Vite owns clientDevPort during local dev; a mistaken PORT=5173 breaks npm run dev.
  if (process.env.NODE_ENV !== "production" && configured === config.server.clientDevPort) {
    return config.server.port;
  }
  return configured;
}

function parseOptionalNonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) return undefined;
  return parsed;
}

function parseOptionalPositiveInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) return undefined;
  return parsed;
}
