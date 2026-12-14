import type { RequestHandler } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { AuthUser, AuthTokenPayload, SystemRole } from "../../shared/authTypes";
import { verifyAccessToken, type TokenConfig } from "../auth/tokens";
import { createSnowflakeIdentityResolver, type SnowflakeIdentityResolver } from "../auth/snowflakeIngress";
import type { Repositories } from "../db/repositories";

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      tokenPayload?: AuthTokenPayload;
    }
  }
}

export function createAuthenticateMiddleware(
  config: AppConfig,
  repos?: Repositories,
  snowflakeResolver?: SnowflakeIdentityResolver
): RequestHandler {
  if (!config.auth.enabled || config.auth.strategy === "none") {
    return (req, _res, next) => {
      req.user = {
        id: "system",
        email: "admin@local",
        displayName: "Local Admin",
        authProvider: "local",
        role: "admin" as SystemRole,
        isActive: true
      };
      next();
    };
  }

  if (config.auth.strategy === "snowflake") {
    if (!repos && !snowflakeResolver) {
      throw new Error("The snowflake auth strategy requires repositories");
    }
    const resolver = snowflakeResolver ?? createSnowflakeIdentityResolver(config, repos!);
    return (req, res, next) => {
      resolver.resolve(req).then(result => {
        if (!result.ok) {
          res.status(result.status).json({ error: result.error, code: result.code });
          return;
        }
        req.user = result.user;
        next();
      }, next);
    };
  }

  const tokenConfig: TokenConfig = {
    secret: process.env.JWT_SECRET || config.auth.jwt.secret,
    accessTokenExpiry: config.auth.jwt.accessTokenExpiry,
    refreshTokenExpiry: config.auth.jwt.refreshTokenExpiry
  };

  return (req, res, next) => {
    // Allow public read-only access to client configuration for branding and login UI
    const isPublicConfigGet =
      req.method === "GET" &&
      (req.path === "/config" || req.path === "/config/" || req.originalUrl === "/api/config" || req.originalUrl === "/api/config/");

    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      if (isPublicConfigGet) {
        return next();
      }
      return res.status(401).json({ error: "Authentication required", code: "NO_TOKEN" });
    }

    const token = header.slice(7);
    try {
      const payload = verifyAccessToken(token, tokenConfig);
      req.tokenPayload = payload;
      req.user = {
        id: payload.sub,
        email: payload.email,
        displayName: payload.email.split("@")[0],
        authProvider: "local",
        role: payload.role,
        isActive: true
      };
      next();
    } catch {
      if (isPublicConfigGet) {
        return next();
      }
      return res.status(401).json({ error: "Invalid or expired token", code: "INVALID_TOKEN" });
    }
  };
}
