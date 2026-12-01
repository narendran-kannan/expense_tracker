import { NextRequest, NextResponse } from "next/server";
import { AGENT_SCOPES, getRemoteAuthConfig } from "@/lib/agent/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * RFC 9728 protected-resource metadata. This is what a 401's
 * `WWW-Authenticate` header points at, so an MCP client can discover the
 * authorization server without out-of-band configuration.
 */
export function GET(request: NextRequest) {
  const origin = new URL(request.url).origin;
  const { resourceUri } = getRemoteAuthConfig(origin);

  return NextResponse.json(
    {
      resource: resourceUri,
      authorization_servers: [origin],
      scopes_supported: [AGENT_SCOPES.READ, AGENT_SCOPES.WRITE],
      bearer_methods_supported: ["header"],
      resource_name: "Expense Tracker MCP",
    },
    {
      headers: {
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}
