import type { SnowflakeDatabaseConfig } from "../../shared/appConfigTypes";

/**
 * Snowflake integration tests run against DIMBUILDER_APP.TEST (never the APP schema that holds real
 * data). Settings come from SF_TEST_* variables, falling back to the app's SNOWFLAKE_* variables.
 */
export function snowflakeTestConfig(): SnowflakeDatabaseConfig {
  const env = process.env;
  const config: SnowflakeDatabaseConfig = {
    account: env.SF_TEST_ACCOUNT ?? env.SNOWFLAKE_ACCOUNT,
    username: env.SF_TEST_USER ?? env.SNOWFLAKE_USER,
    token: env.SF_TEST_TOKEN ?? env.SNOWFLAKE_TOKEN,
    privateKeyPath: env.SF_TEST_PRIVATE_KEY_PATH ?? env.SNOWFLAKE_PRIVATE_KEY_PATH,
    role: env.SF_TEST_ROLE ?? env.SNOWFLAKE_ROLE,
    warehouse: env.SF_TEST_WAREHOUSE ?? env.SNOWFLAKE_WAREHOUSE,
    database: env.SF_TEST_DATABASE ?? env.SNOWFLAKE_DATABASE ?? "DIMBUILDER_APP",
    schema: env.SF_TEST_SCHEMA ?? "TEST"
  };
  if (config.schema?.toUpperCase() === "APP") {
    throw new Error("Refusing to run destructive Snowflake tests against the APP schema. Use SF_TEST_SCHEMA=TEST.");
  }
  return config;
}

export function hasSnowflakeTestConfig(): boolean {
  const config = snowflakeTestConfig();
  return Boolean(config.account && config.username && (config.token || config.privateKeyPath));
}
