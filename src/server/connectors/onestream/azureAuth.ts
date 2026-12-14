import type { Environment } from "../../../shared/environmentTypes";

/**
 * Azure AD (Microsoft Entra ID) OAuth2 client-credentials token acquisition, used to get
 * a bearer token for both the OneStream REST API and (separately) Blob Storage access.
 * Tokens are cached in-memory per environment until shortly before they expire.
 */

interface CachedToken {
  accessToken: string;
  expiresAt: number; // epoch ms
}

const tokenCache = new Map<string, CachedToken>();
const EXPIRY_BUFFER_MS = 60_000;

function cacheKey(env: Pick<Environment, "tenantId" | "clientId" | "azureAdScope">): string {
  return `${env.tenantId}:${env.clientId}:${env.azureAdScope}`;
}

/**
 * Acquires (and caches) an Azure AD access token via the OAuth2 client-credentials grant.
 * scope defaults to "https://graph.microsoft.com/.default" only as a last resort - callers
 * should always configure the real resource/scope OneStream's Azure AD app registration expects.
 */
export async function acquireAzureAdToken(env: Environment): Promise<string> {
  const key = cacheKey(env);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + EXPIRY_BUFFER_MS) {
    return cached.accessToken;
  }

  if (!env.tenantId || !env.clientId || !env.clientSecret) {
    throw new Error("Azure AD tenantId, clientId, and clientSecret are required to acquire a token.");
  }

  const scope = env.azureAdScope || `api://${env.clientId}/.default`;
  const tokenUrl = `https://login.microsoftonline.com/${env.tenantId}/oauth2/v2.0/token`;

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.clientId,
      client_secret: env.clientSecret,
      scope
    }),
    signal: AbortSignal.timeout(30_000)
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Azure AD token request failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`);
  }

  const data = (await response.json()) as { access_token: string; expires_in: number };
  tokenCache.set(key, {
    accessToken: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000
  });
  return data.access_token;
}

/** Clears the cached token for an environment (e.g. after credentials change). */
export function clearAzureAdTokenCache(env: Pick<Environment, "tenantId" | "clientId" | "azureAdScope">): void {
  tokenCache.delete(cacheKey(env));
}
