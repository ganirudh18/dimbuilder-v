import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

if (existsSync(".env")) process.loadEnvFile(".env");

/**
 * `npm run test:snowflake`: runs the Snowflake client tests plus the existing repository/API suites
 * against DIMBUILDER_APP.TEST. Tests that exercise SQLite internals (raw PRAGMA, file migrations,
 * the SQLite client itself) or other backends are excluded because they do not apply to Snowflake.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["src/test/setup.ts", "src/test/snowflake/setupSnowflake.ts"],
    include: ["src/test/**/*.test.ts"],
    exclude: [
      "src/test/postgres*.test.ts",
      "src/test/sqliteToPostgres.test.ts",
      "src/test/dbBootstrapSeeds.test.ts",
      "src/test/createDbClient.test.ts",
      "src/test/database.test.ts",
      "src/test/migration*.test.ts",
      "src/test/artifactRetention.test.ts",
      "src/test/sqliteClient*.test.ts"
    ],
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 300_000
  }
});
