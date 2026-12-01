import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { AGENT_SCOPES } from "./config";
import { authenticate, parseQuery } from "./http";
import { isAgentError } from "./errors";
import { resetRateLimits } from "./rate-limit";
import { issueAccessToken } from "./token";
import { listTransactionsInputSchema } from "./schemas";

const ORIGIN = "http://localhost:3003";
const RESOURCE = `${ORIGIN}/api/mcp`;

function request(token?: string) {
  return new NextRequest(`${ORIGIN}/api/v1/transactions`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function token(scopes: ("expense.read" | "expense.write")[]) {
  return issueAccessToken({
    clientId: "test-client",
    scopes,
    resourceUri: RESOURCE,
    issuer: ORIGIN,
  }).token;
}

beforeEach(() => {
  process.env.MCP_TOKEN_SECRET = "test-secret-value";
  process.env.MCP_RESOURCE_URI = RESOURCE;
  process.env.MCP_CLIENT_ID = "test-client";
  process.env.MCP_CLIENT_SECRET = "test-client-secret";
  delete process.env.MCP_RATE_LIMIT_RPS;
  resetRateLimits();
});

afterEach(() => {
  delete process.env.MCP_TOKEN_SECRET;
  delete process.env.MCP_RESOURCE_URI;
  delete process.env.MCP_CLIENT_ID;
  delete process.env.MCP_CLIENT_SECRET;
  resetRateLimits();
});

describe("REST bearer auth", () => {
  it("401s without a bearer token and advertises the metadata URL", async () => {
    try {
      await authenticate(request(), AGENT_SCOPES.READ);
      expect.unreachable();
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (isAgentError(error)) {
        expect(error.status).toBe(401);
        expect(error.headers?.["WWW-Authenticate"]).toContain(
          "/.well-known/oauth-protected-resource"
        );
      }
    }
  });

  it("rejects an invalid token", async () => {
    await expect(
      authenticate(request("not-a-jwt"), AGENT_SCOPES.READ)
    ).rejects.toMatchObject({ status: 401, code: "invalid_token" });
  });

  it("403s when a read-only token calls a write route", async () => {
    await expect(
      authenticate(request(token(["expense.read"])), AGENT_SCOPES.WRITE)
    ).rejects.toMatchObject({
      status: 403,
      code: "insufficient_scope",
    });
  });

  it("accepts a correctly scoped token", async () => {
    const principal = await authenticate(
      request(token(["expense.read", "expense.write"])),
      AGENT_SCOPES.WRITE
    );
    expect(principal.id).toBe("test-client");
    expect(principal.scopes).toContain("expense.write");
  });
});

describe("query parsing", () => {
  it("turns a malformed query into a validation error", () => {
    const req = new NextRequest(`${ORIGIN}/api/v1/transactions?limit=0`);
    try {
      parseQuery(req, listTransactionsInputSchema);
      expect.unreachable();
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (isAgentError(error)) {
        expect(error.status).toBe(400);
        expect(error.code).toBe("validation_error");
      }
    }
  });
});
