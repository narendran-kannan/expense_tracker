import { NextRequest, NextResponse } from "next/server";
import { AGENT_SCOPES, getRemoteAuthConfig } from "@/lib/agent/config";
import { recordAudit } from "@/lib/agent/audit";
import { checkRateLimit } from "@/lib/agent/rate-limit";
import {
  issueAccessToken,
  parseBasicAuth,
  resolveRequestedScopes,
  verifyClientCredentials,
} from "@/lib/agent/token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(
  error: string,
  description: string,
  status: number,
  extraHeaders?: Record<string, string>
) {
  return NextResponse.json(
    { error, error_description: description },
    { status, headers: { ...NO_STORE, ...extraHeaders } }
  );
}

async function readParams(request: NextRequest): Promise<URLSearchParams | null> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return new URLSearchParams(await request.text());
  }
  if (contentType.includes("application/json")) {
    try {
      const body = (await request.json()) as Record<string, unknown>;
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body)) {
        if (typeof value === "string") params.set(key, value);
      }
      return params;
    } catch {
      return null;
    }
  }
  return null;
}

function clientIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

/**
 * POST /api/oauth/token — `client_credentials` grant (SEP-1046).
 *
 * The owner pre-registers one client id/secret in env and exchanges it for a
 * short-lived JWT bound to this app's canonical resource URI. No refresh
 * tokens, no dynamic client registration, no authorization-code flow.
 */
export async function POST(request: NextRequest) {
  const origin = new URL(request.url).origin;
  const config = getRemoteAuthConfig(origin);

  if (!config.configured) {
    return oauthError(
      "temporarily_unavailable",
      "The token endpoint is not configured",
      503
    );
  }

  const ipLimit = checkRateLimit(`oauth-token:${clientIp(request)}`, 1);
  if (!ipLimit.allowed) {
    return oauthError("temporarily_unavailable", "Too many token requests", 429, {
      "Retry-After": String(ipLimit.retryAfterSeconds),
    });
  }

  const params = await readParams(request);
  if (!params) {
    return oauthError(
      "invalid_request",
      "Send application/x-www-form-urlencoded or application/json",
      400
    );
  }

  if (params.get("grant_type") !== "client_credentials") {
    return oauthError(
      "unsupported_grant_type",
      "Only client_credentials is supported",
      400
    );
  }

  let clientId = params.get("client_id");
  let clientSecret = params.get("client_secret");
  const basic = parseBasicAuth(request.headers.get("authorization"));
  if (basic) {
    [clientId, clientSecret] = basic;
  }

  if (!verifyClientCredentials(clientId, clientSecret, origin)) {
    recordAudit({
      principal: clientId ?? "unknown-client",
      action: "oauth.token",
      outcome: "denied",
      status: 401,
    });
    return oauthError("invalid_client", "Invalid client credentials", 401, {
      "WWW-Authenticate": 'Basic realm="expense-tracker"',
    });
  }

  const requested = resolveRequestedScopes(params.get("scope"));
  if (requested.invalid.length > 0) {
    return oauthError(
      "invalid_scope",
      `Unsupported scopes: ${requested.invalid.join(", ")}`,
      400
    );
  }

  // A write grant implies read so the client can inspect what it mutates.
  const scopes = requested.scopes.includes(AGENT_SCOPES.WRITE)
    ? Array.from(new Set([AGENT_SCOPES.READ, ...requested.scopes]))
    : requested.scopes;

  const { token, claims, expiresIn } = issueAccessToken({
    clientId: clientId as string,
    scopes,
    resourceUri: config.resourceUri,
    issuer: origin,
  });

  recordAudit({
    principal: clientId as string,
    action: "oauth.token",
    outcome: "ok",
    detail: claims.scope,
  });

  return NextResponse.json(
    {
      access_token: token,
      token_type: "Bearer",
      expires_in: expiresIn,
      scope: claims.scope,
    },
    { headers: NO_STORE }
  );
}
