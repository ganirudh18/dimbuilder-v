import "./middleware/asyncErrors";
import { existsSync } from "node:fs";
import path from "node:path";
import compression from "compression";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { AppConfig } from "../shared/appConfigTypes";
import { allModulesEnabled, resolveModulesConfig } from "../shared/modulesConfig";
import type { AppDatabase } from "./db/database";
import { createDatabase, isAppDatabase } from "./db/database";
import type { DbClient } from "./db/dbClient";
import { createRepositories } from "./db/repositories";
import { logger } from "./logger";
import { createBasicAuthMiddleware } from "./middleware/basicAuth";
import { createAuthenticateMiddleware } from "./middleware/authenticate";
import { createSnowflakeIdentityResolver } from "./auth/snowflakeIngress";
import { makerWriteGuard } from "./approval/approvalMiddleware";
import { requestContextMiddleware } from "./requestContext";
import { generalRateLimiter, heavyOperationRateLimiter } from "./middleware/rateLimiter";
import { requestLogger } from "./middleware/requestLogger";
import { registerApiRoutes } from "./registerApiRoutes";
import { createAuthRouter } from "./routes/auth";

function resolveTestAwareConfig(config: AppConfig): AppConfig {
  if (config.operations?.respectModuleGating || process.env.VITEST !== "true") {
    return config;
  }
  return {
    ...config,
    // Do not merge config.modules here — defaultAppConfig leaves flags false and would disable routes in tests.
    modules: allModulesEnabled(),
    ai: {
      ...(config.ai ?? defaultAppConfig.ai!),
      enabled: true
    }
  };
}

export function createApp(db: AppDatabase | DbClient = createDatabase(), config: AppConfig = defaultAppConfig) {
  const effectiveConfig = resolveTestAwareConfig(config);
  const app = express();
  const repos = createRepositories(db);

  // Behind a reverse proxy (Snowpark Container Services ingress) req.ip must come from
  // X-Forwarded-For, otherwise every user shares the proxy address for rate limiting.
  if (process.env.TRUST_PROXY) {
    const hops = Number(process.env.TRUST_PROXY);
    app.set("trust proxy", Number.isFinite(hops) ? hops : process.env.TRUST_PROXY);
  }

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(compression({ threshold: 2048 }));
  const corsOrigins = effectiveConfig.server.corsOrigins;
  app.use(cors(corsOrigins?.length ? { origin: corsOrigins } : undefined));
  app.use(express.json({ limit: "25mb" }));
  app.use(requestLogger);

  // Health check is unauthenticated
  app.get("/api/health", async (_req, res) => {
    try {
      if (isAppDatabase(db)) {
        db.prepare("SELECT 1").get();
      } else {
        await db.queryOne("SELECT 1");
      }
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false, error: "Database unavailable" });
    }
  });

  // Auth routes handle their own authentication
  const snowflakeResolver = effectiveConfig.auth.enabled && effectiveConfig.auth.strategy === "snowflake"
    ? createSnowflakeIdentityResolver(effectiveConfig, repos)
    : undefined;
  app.use("/api/auth", createAuthRouter(repos, effectiveConfig, snowflakeResolver));

  // Apply authentication to all /api routes below depending on strategy
  if (effectiveConfig.auth.strategy === "none" && effectiveConfig.auth.enabled && effectiveConfig.auth.username) {
    // Legacy basic auth fallback when strategy is "none" with credentials configured
    app.use("/api", createBasicAuthMiddleware(effectiveConfig.auth));
  } else if (effectiveConfig.auth.strategy !== "none") {
    // JWT-based authentication for local/oidc strategies; Snowflake ingress identity for "snowflake"
    app.use("/api", createAuthenticateMiddleware(effectiveConfig, repos, snowflakeResolver));
  }

  // Attribute writes to the signed-in user, then stop developers (makers) from calling any write
  // endpoint that does not route their change through admin approval.
  app.use("/api", requestContextMiddleware);
  app.use("/api", makerWriteGuard);

  app.use("/api", generalRateLimiter);
  app.use("/api/import", heavyOperationRateLimiter);
  app.use("/api/export", heavyOperationRateLimiter);

  registerApiRoutes(app, repos, db, effectiveConfig, resolveModulesConfig(effectiveConfig));

  // Serve the built React SPA in production. API routes above take precedence;
  // any non-/api path falls back to index.html for client-side routing.
  const clientDir = process.env.CLIENT_DIST_DIR ?? path.resolve(process.cwd(), "dist");
  if (existsSync(clientDir)) {
    // Vite emits content-hashed file names under /assets, so they can be cached for a year;
    // index.html must always be revalidated so a new deployment is picked up immediately.
    app.use("/assets", express.static(path.join(clientDir, "assets"), { immutable: true, maxAge: "365d" }));
    app.use(express.static(clientDir, { index: false, maxAge: 0 }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(clientDir, "index.html"));
    });
  }

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    const rawMessage = error instanceof Error ? error.message : "Unexpected server error";
    const status = resolveErrorStatus(error);
    logger.error({ err: error, status, method: req.method, path: req.path }, rawMessage);
    // Express closes the connection itself when the response has already started.
    if (res.headersSent) return next(error);
    // Database errors carry the failing SQL for the server log only; never send it to the browser.
    const message = rawMessage.split("\nSQL:")[0];
    res.status(status).json({ error: message });
  });

  return app;
}

function resolveErrorStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 500;

  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  const candidate = typeof status === "number" ? status : statusCode;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) return 500;

  return Math.min(599, Math.max(400, Math.trunc(candidate)));
}
