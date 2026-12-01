import { describe, it, expect } from "vitest";
import {
  insightsInputSchema,
  listTransactionsInputSchema,
  resolvePeriod,
  resolveRange,
  setBudgetInputSchema,
} from "./schemas";

describe("resolvePeriod", () => {
  it("parses a YYYY-MM period into zero-based month", () => {
    expect(resolvePeriod({ period: "2026-11" })).toEqual({
      type: "month",
      year: 2026,
      month: 10,
    });
  });

  it("parses a YYYY period as a year", () => {
    expect(resolvePeriod({ period: "2026" })).toEqual({
      type: "year",
      year: 2026,
    });
  });

  it("accepts a 1-12 month and converts it", () => {
    expect(resolvePeriod({ month: 2, year: 2026 })).toEqual({
      type: "month",
      year: 2026,
      month: 1,
    });
  });
});

describe("query coercion", () => {
  it("coerces URL string query values", () => {
    const parsed = listTransactionsInputSchema.parse({
      limit: "25",
      offset: "5",
      is_cc_payment: "false",
      needs_review: "true",
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.offset).toBe(5);
    expect(parsed.is_cc_payment).toBe(false);
    expect(parsed.needs_review).toBe(true);
  });

  it("defaults limit/offset/force", () => {
    expect(listTransactionsInputSchema.parse({}).limit).toBe(100);
    expect(listTransactionsInputSchema.parse({}).offset).toBe(0);
    expect(insightsInputSchema.parse({}).force).toBe(false);
  });

  it("accepts spend_class for tracked/counted filtering", () => {
    expect(
      listTransactionsInputSchema.parse({ spend_class: "tracked" }).spend_class
    ).toBe("tracked");
    expect(
      listTransactionsInputSchema.safeParse({ spend_class: "nonsense" }).success
    ).toBe(false);
  });

  it("rejects out-of-range months and non-positive budgets", () => {
    expect(listTransactionsInputSchema.safeParse({ month: "13" }).success).toBe(
      false
    );
    expect(
      setBudgetInputSchema.safeParse({ month: 1, year: 2026, amount: 0 }).success
    ).toBe(false);
  });
});

describe("resolveRange", () => {
  const now = new Date(2026, 10, 30);

  it("uses a full month for a period", () => {
    const range = resolveRange({ limit: 100, offset: 0 }, now);
    expect(range.from.getDate()).toBe(1);
    expect(range.from.getMonth()).toBe(10);
    expect(range.to.getMonth()).toBe(10);
    expect(range.to.getHours()).toBe(23);
  });

  it("expands date-only from/to boundaries to start/end of day", () => {
    const range = resolveRange(
      {
        from: "2026-11-01",
        to: "2026-11-15",
        limit: 100,
        offset: 0,
      },
      now
    );
    expect(range.from.getHours()).toBe(0);
    expect(range.to.getHours()).toBe(23);
    expect(range.to.getDate()).toBe(15);
  });

  it("rejects a one-sided range", () => {
    expect(() =>
      resolveRange({ from: "2026-11-01", limit: 100, offset: 0 }, now)
    ).toThrow(/Both `from` and `to`/);
  });
});
