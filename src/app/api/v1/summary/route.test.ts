import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getSummary: vi.fn(),
}));

vi.mock("@/lib/agent/service", () => ({
  getSummary: mocks.getSummary,
}));

import { GET } from "./route";
import { resetRateLimits } from "@/lib/agent/rate-limit";
import { issueAccessToken } from "@/lib/agent/token";

const ORIGIN = "http://localhost:3003";
const RESOURCE = `${ORIGIN}/api/mcp`;

function token() {
  return issueAccessToken({
    clientId: "test-client",
    scopes: ["expense.read"],
    resourceUri: RESOURCE,
    issuer: ORIGIN,
  }).token;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MCP_TOKEN_SECRET = "test-secret-value";
  process.env.MCP_RESOURCE_URI = RESOURCE;
  resetRateLimits();
  mocks.getSummary.mockResolvedValue({
    period: { key: "2026-11" },
    totals: { counted_spend: 1234 },
  });
});

afterEach(() => {
  delete process.env.MCP_TOKEN_SECRET;
  delete process.env.MCP_RESOURCE_URI;
  resetRateLimits();
});

describe("GET /api/v1/summary", () => {
  it("returns the service payload for a valid read token", async () => {
    const request = new NextRequest(
      `${ORIGIN}/api/v1/summary?period=2026-11`,
      { headers: { authorization: `Bearer ${token()}` } }
    );

    const response = await GET(request, { params: Promise.resolve({}) });
    const json = (await response.json()) as {
      totals: { counted_spend: number };
    };

    expect(response.status).toBe(200);
    expect(json.totals.counted_spend).toBe(1234);
    expect(mocks.getSummary).toHaveBeenCalledWith({ period: "2026-11" });
  });

  it("401s without a token", async () => {
    const request = new NextRequest(`${ORIGIN}/api/v1/summary?period=2026-11`);
    const response = await GET(request, { params: Promise.resolve({}) });
    expect(response.status).toBe(401);
  });

  it("400s on an invalid period", async () => {
    const request = new NextRequest(
      `${ORIGIN}/api/v1/summary?period=2026-13`,
      { headers: { authorization: `Bearer ${token()}` } }
    );
    const response = await GET(request, { params: Promise.resolve({}) });
    expect(response.status).toBe(400);
    expect(mocks.getSummary).not.toHaveBeenCalled();
  });
});
