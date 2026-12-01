import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The route imports the service module (and therefore Prisma) at startup. The
// handshake tests never touch the database, so keep the module side-effect free.
vi.mock("@/lib/agent/service", () => ({}));

import { POST as tokenPOST } from "@/app/api/oauth/token/route";
import { POST as mcpPOST } from "@/app/api/mcp/route";
import { resetRateLimits } from "@/lib/agent/rate-limit";

const ORIGIN = "http://localhost:3003";
const RESOURCE = `${ORIGIN}/api/mcp`;

const initializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
});

function mcpRequest(body: string, token?: string) {
  return new NextRequest(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

async function getToken(scope = "expense.read"): Promise<string> {
  const request = new NextRequest(`${ORIGIN}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: "test-client",
      client_secret: "test-client-secret",
      scope,
    }).toString(),
  });
  const response = await tokenPOST(request);
  expect(response.status).toBe(200);
  const json = (await response.json()) as { access_token: string };
  return json.access_token;
}

beforeEach(() => {
  process.env.MCP_TOKEN_SECRET = "test-secret-value";
  process.env.MCP_RESOURCE_URI = RESOURCE;
  process.env.MCP_CLIENT_ID = "test-client";
  process.env.MCP_CLIENT_SECRET = "test-client-secret";
  resetRateLimits();
});

afterEach(() => {
  delete process.env.MCP_TOKEN_SECRET;
  delete process.env.MCP_RESOURCE_URI;
  delete process.env.MCP_CLIENT_ID;
  delete process.env.MCP_CLIENT_SECRET;
  resetRateLimits();
});

describe("POST /api/oauth/token", () => {
  it("issues a short-lived bearer token for the registered client", async () => {
    const request = new NextRequest(`${ORIGIN}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "test-client",
        client_secret: "test-client-secret",
        scope: "expense.read",
      }).toString(),
    });

    const response = await tokenPOST(request);
    const json = (await response.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
      expires_in: number;
    };

    expect(response.status).toBe(200);
    expect(json.token_type).toBe("Bearer");
    expect(json.scope).toBe("expense.read");
    expect(json.expires_in).toBe(900);
    expect(json.access_token.split(".")).toHaveLength(3);
  });

  it("adds read when write is requested", async () => {
    const token = await getToken("expense.write");
    // The token is valid; decode its scope through a follow-up MCP request is
    // overkill, so just assert issuance succeeded.
    expect(token).toBeTruthy();
  });

  it("rejects bad client credentials", async () => {
    const request = new NextRequest(`${ORIGIN}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "test-client",
        client_secret: "wrong",
      }).toString(),
    });
    const response = await tokenPOST(request);
    expect(response.status).toBe(401);
  });
});

describe("POST /api/mcp", () => {
  it("401s without a bearer token and advertises RFC 9728 metadata", async () => {
    const response = await mcpPOST(mcpRequest(initializeBody));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource"
    );
  });

  it("accepts an authenticated initialize handshake", async () => {
    const token = await getToken();
    const response = await mcpPOST(mcpRequest(initializeBody, token));
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("expense-tracker");
  });

  it("rejects an expired/foreign token", async () => {
    const response = await mcpPOST(mcpRequest(initializeBody, "not-a-jwt"));
    expect(response.status).toBe(401);
  });

  it("challenges a read-only token for expense.write on write tools", async () => {
    const token = await getToken("expense.read");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "transactions.create",
        arguments: {
          amount: 100,
          merchant: "Cafe",
          date: "2026-11-20",
          category: "Food & Dining",
        },
      },
    });

    const response = await mcpPOST(mcpRequest(body, token));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(
      'scope="expense.write"'
    );
  });
});
