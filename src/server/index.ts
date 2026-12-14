import "./middleware/asyncErrors";
import { createApp } from "./app";
import { loadAppConfig } from "./config/loadAppConfig";
import { createDbClient, dbConfigFromAppConfig } from "./db/createDbClient";
import { isAppDatabase } from "./db/database";
import type { DbClient } from "./db/dbClient";
import { createRepositories } from "./db/repositories";
import { createJobScheduler } from "./scheduler/jobScheduler";
import { hashPassword } from "./auth/passwords";
import type { SystemRole } from "../shared/authTypes";
import { logger } from "./logger";

const DEFAULT_USERS: Array<{ id: string; email: string; displayName: string; role: SystemRole }> = [
  { id: "seeded-naga", email: "naga@dimbuilder.local", displayName: "Naga", role: "admin" },
  { id: "seeded-karthikeya", email: "karthikeya@dimbuilder.local", displayName: "Karthikeya", role: "author" },
  { id: "seeded-anirudh", email: "anirudh@dimbuilder.local", displayName: "Anirudh", role: "author" }
];

async function seedDefaultUsers(repos: ReturnType<typeof createRepositories>) {
  const config = loadAppConfig();
  // Snowflake ingress identity has no app passwords; demo logins would only add stray admins.
  if (!config.auth.enabled || config.auth.strategy === "none" || config.auth.strategy === "snowflake") return;

  const password = process.env.DEFAULT_USER_PASSWORD || "1234567890";
  const passwordHash = await hashPassword(password);

  for (const user of DEFAULT_USERS) {
    const existing = await repos.users.findUserByEmail(user.email);
    if (existing) continue;

    await repos.users.createUser({
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      passwordHash,
      authProvider: "local",
      role: user.role
    });

    logger.info(`Seeded default login for ${user.displayName} (${user.email})`);
  }
}

async function main() {
  const config = loadAppConfig();
  const db = await createDbClient(dbConfigFromAppConfig(config));
  const repos = createRepositories(db);
  const app = createApp(db, config);

  // Security: warn if JWT secret is still the default placeholder
  if (config.auth.enabled && config.auth.jwt.secret === "change-me-in-production") {
    logger.warn("JWT secret is set to the default placeholder. Set JWT_SECRET environment variable before deploying.");
  }

  await seedDefaultUsers(repos);

  const server = app.listen(config.server.port, config.server.host, () => {
    logger.info(`${config.application.productName} API listening on http://${config.server.host}:${config.server.port}`);
  });

  // Cron-scheduled jobs (incl. OneStream delta sync / drift checks). SCHEDULER_ENABLED=false turns it off.
  const scheduler = createJobScheduler(repos, config);
  if (process.env.SCHEDULER_ENABLED !== "false") {
    scheduler.start();
    logger.info("Job scheduler started (cron jobs evaluated every minute)");
  }

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      logger.error(
        `Port ${config.server.port} is already in use. Stop the other process or run scripts\\restart-services.bat, then try again.`
      );
      process.exit(1);
    }
    throw error;
  });

  async function shutdown(signal: string) {
    logger.info(`${signal} received. Shutting down gracefully...`);
    scheduler.stop();
    server.close(async () => {
      logger.info("HTTP server closed.");
      await closeDatabase(db);
      logger.info("Database closed.");
      process.exit(0);
    });

    // Force exit after 10 seconds if graceful shutdown hangs
    setTimeout(() => {
      logger.error("Graceful shutdown timed out. Forcing exit.");
      process.exit(1);
    }, 10_000).unref();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // A failed background promise must not take the whole API down (Node's default is to exit),
  // which would drop every in-flight request for every user.
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "Unhandled promise rejection (request kept the server alive)");
  });
}

async function closeDatabase(db: DbClient | ReturnType<typeof import("./db/database").createDatabase>) {
  if (isAppDatabase(db)) {
    db.close();
    return;
  }
  await db.close();
}

void main().catch((error) => {
  logger.error({ err: error }, "Failed to start server");
  process.exit(1);
});
