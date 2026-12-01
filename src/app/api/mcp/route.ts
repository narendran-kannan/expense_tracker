import { createMcpHandler, requireBearerAuth } from "@modelcontextprotocol/server";
import { AGENT_SCOPES, getRemoteAuthConfig } from "@/lib/agent/config";
import { recordAudit } from "@/lib/agent/audit";
import { mcpServerFactory } from "@/lib/agent/mcp-server";
import { checkRateLimit } from "@/lib/agent/rate-limit";
import { verifyAccessToken } from "@/lib/agent/token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Remote MCP endpoint over streamable HTTP (2026-07-28) with a stateless
 * 2025-era fallback. Auth is enforced *before* the MCP handler: every request
 * needs a bearer token whose `aud` matches this resource and which carries
 * `expense.read`. Write tools additionally challenge for `expense.write`.
 */
const handler = createMcpHandler(mcpServerFactory, {
  legacy: "stateless",
  onerror: (error) => console.error("MCP handler error:", error),
});

async function serve(request: Request): Promise<Response> {
  const origin = new URL(request.url).origin;
  const config = getRemoteAuthConfig(origin);

  if (!config.configured) {
    return Response.json(
      {
        error: "mcp_not_configured",
        message:
          "Set MCP_CLIENT_ID and MCP_CLIENT_SECRET to enable the remote MCP endpoint",
      },
      { status: 503 }
    );
  }

  const gate = requireBearerAuth({
    verifier: {
      verifyAccessToken: async (token) =>
        verifyAccessToken(token, config.resourceUri),
    },
    requiredScopes: [AGENT_SCOPES.READ],
    expectedResource: new URL(config.resourceUri),
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
  });

  const auth = await gate(request);
  if (auth instanceof Response) {
    recordAudit({
      principal: "unauthenticated",
      action: `MCP ${request.method}`,
      outcome: "denied",
      status: auth.status,
    });
    return auth;
  }

  const limit = checkRateLimit(`mcp:${auth.clientId}`);
  if (!limit.allowed) {
    recordAudit({
      principal: auth.clientId,
      action: `MCP ${request.method}`,
      outcome: "denied",
      status: 429,
    });
    return Response.json(
      { error: "rate_limited", message: "Too many requests for this principal" },
      {
        status: 429,
        headers: { "Retry-After": String(limit.retryAfterSeconds) },
      }
    );
  }

  const response = await handler.fetch(request, { authInfo: auth });
  if (response.status === 403) {
    recordAudit({
      principal: auth.clientId,
      action: `MCP ${request.method}`,
      outcome: "denied",
      status: 403,
      detail: "insufficient_scope",
    });
  }
  return response;
}

export const POST = serve;
export const GET = serve;
export const DELETE = serve;
