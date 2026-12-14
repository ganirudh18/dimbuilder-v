import type { Request } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { AuthUser, SystemRole } from "../../shared/authTypes";
import { SYSTEM_ROLES } from "../../shared/authTypes";
import type { Repositories, UserRow } from "../db/repositories";

/**
 * Snowpark Container Services authenticated public ingress replaces any client-supplied
 * value of these headers with the signed-in Snowflake user, so they can be trusted for
 * requests that arrive through the public endpoint.
 */
const USER_HEADER = "sf-context-current-user";
const EMAIL_HEADER = "sf-context-current-user-email";

const CACHE_TTL_MS = 30_000;

const activeResolvers = new Set<{ invalidate(userId?: string): void }>();

/** Called after a user's role or status is changed so the next request re-reads it. */
export function invalidateSnowflakeIdentityCache(userId?: string): void {
  for (const resolver of activeResolvers) resolver.invalidate(userId);
}

export type SnowflakeIdentityResult =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401 | 403; error: string; code: string };

interface CacheEntry {
  user: AuthUser;
  expiresAt: number;
}

export function normalizeSnowflakeUserName(value: string): string {
  return value.trim().toUpperCase();
}

export function isConfiguredAdmin(config: AppConfig, userName: string): boolean {
  const admins = config.auth.snowflake?.admins ?? [];
  const normalized = normalizeSnowflakeUserName(userName);
  return admins.some(admin => normalizeSnowflakeUserName(admin) === normalized);
}

/** Reads the Snowflake user name; DEV_USER is honoured only outside production for local testing. */
export function readSnowflakeUserName(req: Request): string | null {
  const header = req.headers[USER_HEADER];
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw && raw.trim()) return normalizeSnowflakeUserName(raw);
  if (process.env.NODE_ENV !== "production" && process.env.DEV_USER?.trim()) {
    return normalizeSnowflakeUserName(process.env.DEV_USER);
  }
  return null;
}

function readEmail(req: Request, userName: string): string {
  const header = req.headers[EMAIL_HEADER];
  const raw = Array.isArray(header) ? header[0] : header;
  return raw?.trim() || `${userName.toLowerCase()}@snowflake.local`;
}

function toAuthUser(row: UserRow, role: SystemRole): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    authProvider: "snowflake",
    role,
    isActive: row.is_active === 1,
    avatarUrl: row.avatar_url ?? undefined
  };
}

function coerceRole(value: string, fallback: SystemRole): SystemRole {
  return (SYSTEM_ROLES as string[]).includes(value) ? (value as SystemRole) : fallback;
}

export function createSnowflakeIdentityResolver(config: AppConfig, repos: Repositories) {
  const cache = new Map<string, CacheEntry>();

  async function resolve(req: Request): Promise<SnowflakeIdentityResult> {
    const userName = readSnowflakeUserName(req);
    if (!userName) {
      return { ok: false, status: 401, error: "Snowflake user identity header is missing", code: "NO_SNOWFLAKE_USER" };
    }

    const cached = cache.get(userName);
    if (cached && cached.expiresAt > Date.now()) {
      return { ok: true, user: cached.user };
    }

    const configuredAdmin = isConfiguredAdmin(config, userName);
    let row = await repos.users.findUserByProviderId("snowflake", userName);
    if (!row) {
      await repos.users.createUser({
        id: userName,
        email: await uniqueEmail(readEmail(req, userName), userName),
        displayName: userName,
        authProvider: "snowflake",
        authProviderId: userName,
        role: configuredAdmin ? "admin" : config.auth.defaultRole
      });
      row = await repos.users.findUserByProviderId("snowflake", userName);
      if (!row) {
        return { ok: false, status: 401, error: "Unable to register Snowflake user", code: "USER_CREATE_FAILED" };
      }
    } else if (configuredAdmin && row.role !== "admin") {
      // The configured admin list always wins over a role edited in the UI.
      await repos.users.updateUser(row.id, { role: "admin" });
      row = { ...row, role: "admin" };
    }

    if (row.is_active === 0) {
      return { ok: false, status: 403, error: "Account is disabled", code: "USER_DISABLED" };
    }

    const user = toAuthUser(row, configuredAdmin ? "admin" : coerceRole(row.role, config.auth.defaultRole));
    cache.set(userName, { user, expiresAt: Date.now() + CACHE_TTL_MS });
    return { ok: true, user };
  }

  async function uniqueEmail(email: string, userName: string): Promise<string> {
    const existing = await repos.users.findUserByEmail(email);
    return existing ? `${userName.toLowerCase()}@snowflake.local` : email;
  }

  const resolver = {
    resolve,
    /** Drops cached identities so role changes made in the UI apply immediately. */
    invalidate(userId?: string) {
      if (userId) cache.delete(normalizeSnowflakeUserName(userId));
      else cache.clear();
    }
  };
  activeResolvers.add(resolver);
  return resolver;
}

export type SnowflakeIdentityResolver = ReturnType<typeof createSnowflakeIdentityResolver>;
