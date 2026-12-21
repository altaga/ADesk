/**
 * Forge Invocation Token (FIT) verification for A2A endpoints.
 * Spec: https://developer.atlassian.com/platform/forge/remote/essentials/
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

const JWKS_URL = "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json";
const ISSUER = "forge/invocation-token";

/** Normalized claims used by ADesk A2A handlers. */
export interface FitClaims {
  raw: JWTPayload;
  appId: string;
  installationId: string | null;
  apiBaseUrl: string | null;
  cloudId: string | null;
  principal: string | null;
}

export type FitResult =
  | { ok: true; claims: FitClaims }
  | { ok: false; status: number; message: string };

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

function getJwks(): ReturnType<typeof createRemoteJWKSet> {
  if (!cachedJwks) {
    cachedJwks = createRemoteJWKSet(new URL(JWKS_URL));
  }
  return cachedJwks;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** Pull cloudId from api.atlassian.com/ex/{product}/{cloudId}/... */
function cloudIdFromApiBaseUrl(apiBaseUrl: string | null): string | null {
  if (!apiBaseUrl) return null;
  try {
    const path = new URL(apiBaseUrl).pathname;
    // /ex/jira/<uuid> or /ex/confluence/<uuid>
    const match = path.match(/\/ex\/(?:jira|confluence)\/([0-9a-f-]{36})/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function normalizeClaims(payload: JWTPayload): FitClaims {
  const app = asRecord(payload.app);
  const context = asRecord(payload.context);
  const appId = typeof app?.id === "string" ? app.id : "";
  const installationId =
    (typeof app?.installationId === "string" && app.installationId) ||
    (typeof asRecord(app?.installation)?.id === "string" &&
      (asRecord(app?.installation)?.id as string)) ||
    null;
  // `tenantApiBaseUrl` replaces the deprecated `apiBaseUrl`.
  const claimedBaseUrl =
    (typeof app?.tenantApiBaseUrl === "string" && app.tenantApiBaseUrl) ||
    (typeof app?.apiBaseUrl === "string" && app.apiBaseUrl) ||
    (typeof app?.apiBaseURL === "string" && app.apiBaseURL) ||
    null;
  const cloudId =
    (typeof context?.cloudId === "string" && context.cloudId) ||
    (typeof payload.cloudId === "string" && payload.cloudId) ||
    cloudIdFromApiBaseUrl(claimedBaseUrl) ||
    null;
  // Where the app is also installed in Confluence, the token can name that product's base URL.
  // EdgeOps only calls Jira, which refuses its token there with "scope does not match".
  const apiBaseUrl =
    claimedBaseUrl?.replace(/\/+$/, "").replace("/ex/confluence/", "/ex/jira/") ??
    (cloudId ? `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId)}` : null);
  const principal =
    (typeof payload.principal === "string" && payload.principal) ||
    (typeof payload.sub === "string" && payload.sub) ||
    null;

  return {
    raw: payload,
    appId,
    installationId,
    apiBaseUrl,
    cloudId,
    principal,
  };
}

/**
 * Verify Authorization: Bearer <FIT>. Never logs the raw token.
 */
export async function verifyFit(request: Request, forgeAppAri: string): Promise<FitResult> {
  if (!forgeAppAri.trim()) {
    return { ok: false, status: 401, message: "FORGE_APP_ARI is not configured." };
  }
  const authHeader = request.headers.get("authorization") ?? "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    return { ok: false, status: 401, message: "Missing or malformed Authorization Bearer header." };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { ok: false, status: 401, message: "Empty bearer token." };
  }

  try {
    const { payload } = await jwtVerify(token, getJwks(), {
      issuer: ISSUER,
      audience: forgeAppAri,
    });
    const claims = normalizeClaims(payload);
    if (claims.appId && claims.appId !== forgeAppAri) {
      return { ok: false, status: 401, message: "FIT app.id does not match this Forge app." };
    }
    return { ok: true, claims };
  } catch {
    return { ok: false, status: 401, message: "FIT verification failed." };
  }
}
