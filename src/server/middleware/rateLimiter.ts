import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

const isTest = process.env.NODE_ENV === "test" || process.env.VITEST === "true";

function limitFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/**
 * Rate-limit per signed-in user rather than per IP where possible: behind the Snowpark Container
 * Services ingress every browser shares the proxy address, and the ingress identifies the
 * Snowflake user in the Sf-Context-Current-User header. The key only partitions the rate limit,
 * so it is not used for any authorization decision.
 */
function clientKey(req: Request): string {
  const snowflakeUser = req.headers["sf-context-current-user"];
  if (typeof snowflakeUser === "string" && snowflakeUser) return `sf:${snowflakeUser}`;
  if (req.user?.id && req.user.id !== "system") return `user:${req.user.id}`;
  return ipKeyGenerator(req.ip ?? "unknown");
}

/** General API rate limiter: 1000 requests per minute per user (one page load issues 20-40). */
export const generalRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: isTest ? 10_000 : limitFromEnv("RATE_LIMIT_PER_MINUTE", 1000),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: clientKey,
  message: { error: "Too many requests, please try again later." }
});

/** Stricter rate limiter for heavy operations (import/export): 30 per minute per user */
export const heavyOperationRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: isTest ? 10_000 : limitFromEnv("HEAVY_RATE_LIMIT_PER_MINUTE", 30),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: clientKey,
  // Polling an import job's status is cheap; only the uploads themselves are heavy.
  skip: (req) => req.method === "GET",
  message: { error: "Too many import/export requests, please try again later." }
});
