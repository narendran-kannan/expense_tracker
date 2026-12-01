import { beforeEach, describe, expect, it } from "vitest";
import {
  checkInsightsForceCooldown,
  checkRateLimit,
  resetRateLimits,
} from "./rate-limit";

beforeEach(() => {
  resetRateLimits();
  delete process.env.MCP_INSIGHTS_FORCE_COOLDOWN_SECONDS;
});

describe("checkRateLimit", () => {
  it("allows the burst then refuses with a retry hint", () => {
    const now = 1_000_000;
    const results = [0, 1, 2, 3, 4].map(() => checkRateLimit("p", 2, now));
    expect(results.slice(0, 4).every((r) => r.allowed)).toBe(true);
    expect(results[4].allowed).toBe(false);
    expect(results[4].retryAfterSeconds).toBeGreaterThan(0);
  });

  it("refills over time", () => {
    const now = 1_000_000;
    for (let i = 0; i < 4; i++) checkRateLimit("p", 2, now);
    expect(checkRateLimit("p", 2, now + 500).allowed).toBe(true);
  });

  it("keys buckets per principal", () => {
    const now = 1_000_000;
    for (let i = 0; i < 4; i++) checkRateLimit("a", 2, now);
    expect(checkRateLimit("b", 2, now).allowed).toBe(true);
  });
});

describe("insights force cooldown", () => {
  it("allows once then blocks until the cooldown passes", () => {
    const now = 1_000_000;
    expect(checkInsightsForceCooldown("p", now).allowed).toBe(true);
    expect(checkInsightsForceCooldown("p", now + 1_000).allowed).toBe(false);
    expect(checkInsightsForceCooldown("p", now + 61_000).allowed).toBe(true);
  });
});
