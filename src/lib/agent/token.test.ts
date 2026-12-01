import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OAuthError } from "@modelcontextprotocol/server";
import {
  issueAccessToken,
  resolveRequestedScopes,
  verifyAccessToken,
  verifyClientCredentials,
} from "./token";

const RESOURCE = "http://localhost:3003/api/mcp";

beforeEach(() => {
  process.env.MCP_TOKEN_SECRET = "test-secret-value";
  process.env.MCP_RESOURCE_URI = RESOURCE;
  process.env.MCP_CLIENT_ID = "test-client";
  process.env.MCP_CLIENT_SECRET = "test-client-secret";
});

afterEach(() => {
  delete process.env.MCP_TOKEN_SECRET;
  delete process.env.MCP_RESOURCE_URI;
  delete process.env.MCP_CLIENT_ID;
  delete process.env.MCP_CLIENT_SECRET;
});

function issue(now = new Date("2026-01-01T00:00:00Z")) {
  return issueAccessToken({
    clientId: "test-client",
    scopes: ["expense.read"],
    resourceUri: RESOURCE,
    issuer: "http://localhost:3003",
    ttlSeconds: 900,
    now,
  });
}

describe("access tokens", () => {
  it("round-trips claims into AuthInfo", () => {
    const { token, claims } = issue();
    const auth = verifyAccessToken(
      token,
      RESOURCE,
      new Date("2026-01-01T00:05:00Z")
    );

    expect(auth.clientId).toBe("test-client");
    expect(auth.scopes).toEqual(["expense.read"]);
    expect(auth.resource?.toString()).toBe(RESOURCE);
    expect(auth.expiresAt).toBe(claims.exp);
  });

  it("rejects a token minted for another audience", () => {
    const { token } = issue();
    expect(() =>
      verifyAccessToken(token, "https://other.example/api/mcp")
    ).toThrowError(OAuthError);
  });

  it("rejects an expired token", () => {
    const { token } = issue();
    expect(() =>
      verifyAccessToken(token, RESOURCE, new Date("2026-01-01T01:00:00Z"))
    ).toThrow(/expired/);
  });

  it("rejects a tampered signature", () => {
    const { token } = issue();
    expect(() => verifyAccessToken(`${token}x`, RESOURCE)).toThrow();
  });

  it("ignores a fragment/trailing slash difference in aud", () => {
    const { token } = issue();
    const auth = verifyAccessToken(
      token,
      `${RESOURCE}/#frag`,
      new Date("2026-01-01T00:05:00Z")
    );
    expect(auth.clientId).toBe("test-client");
  });
});

describe("client credentials", () => {
  it("accepts only the registered id/secret", () => {
    expect(verifyClientCredentials("test-client", "test-client-secret")).toBe(
      true
    );
    expect(verifyClientCredentials("test-client", "wrong")).toBe(false);
    expect(verifyClientCredentials("other", "test-client-secret")).toBe(false);
  });

  it("defaults a scope request to read", () => {
    expect(resolveRequestedScopes(null).scopes).toEqual(["expense.read"]);
    expect(resolveRequestedScopes("expense.read expense.write").scopes).toEqual([
      "expense.read",
      "expense.write",
    ]);
    expect(resolveRequestedScopes("expense.admin").invalid).toEqual([
      "expense.admin",
    ]);
  });
});
