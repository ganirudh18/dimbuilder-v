import type { Environment } from "../../../shared/environmentTypes";
import { acquireAzureAdToken } from "./azureAuth";

/**
 * OneStream REST session handling shared by every DimBuilder <-> OneStream call:
 *   1. Bearer token: a OneStream IdentityServer PAT (authMode "pat", the default for
 *      OneStream Cloud / IdentityServer) or an Azure AD client-credentials token ("azure_ad").
 *   2. Authentication/Logon -> logon SessionInfo (SI)
 *   3. Application/OpenApplication -> application-scoped SI, cached per environment.
 *
 * URLs: the web server (BaseWebServerUrl, e.g. .../OneStreamWeb) and the REST API root
 * (.../OneStreamApi) are different paths on OneStream Cloud and 9.x - .../OneStreamWeb/api/*
 * returns 404 there.
 */

export const ONESTREAM_API_VERSION = "7.2.0";

const DEFAULT_TIMEOUT_MS = 60_000;
const SESSION_TTL_MS = 15 * 60_000;

export interface SessionInfo {
  XfBytes: string;
}

export interface OneStreamSession {
  bearerToken: string;
  appSi: SessionInfo;
}

export class OneStreamRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly step: string
  ) {
    super(message);
    this.name = "OneStreamRequestError";
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Web server URL sent as BaseWebServerUrl on Logon, e.g. https://x.onestreamcloud.com/OneStreamWeb */
export function resolveWebServerUrl(env: Pick<Environment, "baseUrl" | "apiBaseUrl">): string {
  const base = trimTrailingSlash(env.baseUrl || "");
  if (base) return base;
  const api = trimTrailingSlash(env.apiBaseUrl || "");
  return api.replace(/\/OneStreamApi$/i, "/OneStreamWeb");
}

/** REST API root, e.g. https://x.onestreamcloud.com/OneStreamApi (derived from baseUrl when not set). */
export function resolveApiBaseUrl(env: Pick<Environment, "baseUrl" | "apiBaseUrl">): string {
  const explicit = trimTrailingSlash(env.apiBaseUrl || "");
  if (explicit) return explicit;
  const base = trimTrailingSlash(env.baseUrl || "");
  if (!base) return "";
  if (/\/OneStreamWeb$/i.test(base)) return base.replace(/\/OneStreamWeb$/i, "/OneStreamApi");
  if (/\/OneStreamApi$/i.test(base)) return base;
  return `${base}/OneStreamApi`;
}

export function buildApiUrl(env: Pick<Environment, "baseUrl" | "apiBaseUrl">, path: string): string {
  const root = resolveApiBaseUrl(env);
  if (!root) throw new OneStreamRequestError("This environment has no OneStream URL configured.", null, "config");
  return `${root}/api/${path.replace(/^\/+/, "")}${path.includes("?") ? "&" : "?"}api-version=${ONESTREAM_API_VERSION}`;
}

async function readErrorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  // Trim HTML error pages (Front Door / IIS) to something readable.
  const cleaned = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > 400 ? `${cleaned.slice(0, 400)}...` : cleaned;
}

/** POSTs JSON to the OneStream REST API with a timeout and a readable error on failure. */
export async function postOneStreamJson<T = Record<string, unknown>>(
  env: Pick<Environment, "baseUrl" | "apiBaseUrl">,
  path: string,
  bearerToken: string,
  body: unknown,
  step: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const url = buildApiUrl(env, path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const reason = err instanceof Error ? (err.name === "TimeoutError" ? `timed out after ${timeoutMs / 1000}s` : describeNetworkError(err)) : "network error";
    throw new OneStreamRequestError(`${step}: could not reach ${new URL(url).host} (${reason}).`, null, step);
  }
  if (!response.ok) {
    const detail = await readErrorDetail(response);
    throw new OneStreamRequestError(
      `${step} failed: HTTP ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`,
      response.status,
      step
    );
  }
  const text = await response.text();
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new OneStreamRequestError(`${step} returned a non-JSON response.`, response.status, step);
  }
}

/** Node's fetch wraps DNS/TLS/egress failures in err.cause - surface the useful part. */
export function describeNetworkError(err: Error): string {
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  if (cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN") {
    return `DNS lookup failed (${cause.code}). In Snowflake SPCS this usually means the host is not in the service's egress network rule`;
  }
  if (cause?.code) return `${cause.code}${cause.message ? `: ${cause.message}` : ""}`;
  return cause?.message || err.message || "network error";
}

function extractSessionInfo(json: Record<string, unknown>, candidateKeys: string[], step: string): SessionInfo {
  if (typeof json.XfBytes === "string") return json as unknown as SessionInfo;
  for (const key of candidateKeys) {
    const value = json[key];
    if (value && typeof value === "object" && "XfBytes" in (value as Record<string, unknown>)) {
      return value as SessionInfo;
    }
  }
  throw new OneStreamRequestError(
    `${step} succeeded but no SessionInfo was found in the response (keys: ${Object.keys(json).join(", ") || "none"}).`,
    null,
    step
  );
}

export async function resolveBearerToken(env: Environment): Promise<string> {
  if (env.authMode === "azure_ad") {
    return acquireAzureAdToken(env);
  }
  const pat = env.personalAccessToken?.trim();
  if (!pat) {
    throw new OneStreamRequestError("No OneStream personal access token is configured for this environment.", null, "config");
  }
  return pat;
}

export async function logon(env: Environment, bearerToken: string): Promise<SessionInfo> {
  const json = await postOneStreamJson(env, "Authentication/Logon", bearerToken, { BaseWebServerUrl: resolveWebServerUrl(env) }, "Logon");
  return extractSessionInfo(json, ["LogonSessionInfo", "Logon SessionInfo", "SessionInfo", "sessionInfo", "SI"], "Logon");
}

export async function openApplication(env: Environment, bearerToken: string, logonSi: SessionInfo): Promise<SessionInfo> {
  if (!env.appName) {
    throw new OneStreamRequestError("This environment has no OneStream application name configured.", null, "config");
  }
  const json = await postOneStreamJson(
    env,
    "Application/OpenApplication",
    bearerToken,
    { ApplicationName: env.appName, SI: logonSi },
    `OpenApplication("${env.appName}")`
  );
  return extractSessionInfo(json, ["ApplicationSessionInfo", "Application SessionInfo", "SessionInfo", "sessionInfo", "SI"], "OpenApplication");
}

interface CachedSession extends OneStreamSession {
  expiresAt: number;
}

const sessionCache = new Map<string, CachedSession>();

function sessionCacheKey(env: Environment): string {
  // updatedAt changes whenever credentials or URLs are edited, which invalidates the cache.
  return `${env.id}:${env.updatedAt}`;
}

export async function connect(env: Environment, options: { forceRefresh?: boolean } = {}): Promise<OneStreamSession> {
  const key = sessionCacheKey(env);
  const cached = sessionCache.get(key);
  if (!options.forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached;
  }
  const bearerToken = await resolveBearerToken(env);
  const logonSi = await logon(env, bearerToken);
  const appSi = await openApplication(env, bearerToken, logonSi);
  const session: CachedSession = { bearerToken, appSi, expiresAt: Date.now() + SESSION_TTL_MS };
  sessionCache.set(key, session);
  return session;
}

export function clearSession(env: Environment): void {
  sessionCache.delete(sessionCacheKey(env));
}

/** Runs a call with the cached session, re-logging-on once if OneStream rejects the session. */
export async function withSession<T>(env: Environment, run: (session: OneStreamSession) => Promise<T>): Promise<T> {
  const session = await connect(env);
  try {
    return await run(session);
  } catch (err) {
    const status = err instanceof OneStreamRequestError ? err.status : null;
    const looksLikeExpiredSession = status === 401 || status === 403 || /session/i.test(err instanceof Error ? err.message : "");
    if (!looksLikeExpiredSession) throw err;
    clearSession(env);
    return run(await connect(env, { forceRefresh: true }));
  }
}
