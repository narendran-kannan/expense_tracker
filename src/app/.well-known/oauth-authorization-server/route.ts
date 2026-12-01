import { NextRequest, NextResponse } from "next/server";
import { AGENT_SCOPES } from "@/lib/agent/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 8414 authorization-server metadata for the self-issued token endpoint. */
export function GET(request: NextRequest) {
  const origin = new URL(request.url).origin;

  return NextResponse.json(
    {
      issuer: origin,
      token_endpoint: `${origin}/api/oauth/token`,
      grant_types_supported: ["client_credentials"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
      ],
      scopes_supported: [AGENT_SCOPES.READ, AGENT_SCOPES.WRITE],
      response_types_supported: [],
    },
    {
      headers: {
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}
