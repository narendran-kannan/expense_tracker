import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  txFindMany: vi.fn(),
  txCount: vi.fn(),
  txFindFirst: vi.fn(),
  txCreate: vi.fn(),
  txFindUnique: vi.fn(),
  catFindMany: vi.fn(),
  catFindFirst: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    transaction: {
      findMany: mocks.txFindMany,
      count: mocks.txCount,
      findFirst: mocks.txFindFirst,
      create: mocks.txCreate,
      findUnique: mocks.txFindUnique,
    },
    category: {
      findMany: mocks.catFindMany,
      findFirst: mocks.catFindFirst,
    },
  },
}));

import { createTransaction, getTracked, listTransactions } from "./service";

const now = new Date(2026, 10, 15);

function row(partial: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    amount: 500,
    merchant: "Swiggy",
    date: now,
    category: "Food & Dining",
    subcategoryRef: { name: "Delivery" },
    is_cc_payment: false,
    confidence_score: 0.9,
    needs_review: false,
    remarks: null,
    source: "email",
    recoverable_amount: null,
    counterparty: null,
    recovery_status: null,
    group_id: null,
    is_emi: false,
    emi_tenure_months: null,
    emi_monthly_amount: null,
    emi_start_date: null,
    repayments: [],
    created_at: now,
    updated_at: now,
    ...partial,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.catFindMany.mockResolvedValue([]);
  mocks.txCount.mockResolvedValue(1);
});

describe("listTransactions", () => {
  it("redacts pipeline-only fields and reuses effective spend", async () => {
    mocks.txFindMany.mockResolvedValue([
      row({ email_message_id: "secret-message-id", amount: 500 }),
    ]);

    const result = await listTransactions({
      period: "2026-11",
      limit: 10,
      offset: 0,
    });

    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].effective_spend).toBe(500);
    expect(result.transactions[0]).not.toHaveProperty("email_message_id");
    expect(JSON.stringify(result)).not.toContain("secret-message-id");
    expect(result.pagination.total).toBe(1);
  });

  it("passes filters through to Prisma", async () => {
    mocks.txFindMany.mockResolvedValue([]);
    mocks.txCount.mockResolvedValue(0);

    await listTransactions({
      period: "2026-11",
      category: "Food & Dining",
      merchant: "swig",
      is_cc_payment: false,
      needs_review: true,
      limit: 10,
      offset: 0,
    });

    const where = mocks.txFindMany.mock.calls[0][0].where;
    expect(where.category).toBe("Food & Dining");
    expect(where.merchant).toEqual({ contains: "swig", mode: "insensitive" });
    expect(where.is_cc_payment).toBe(false);
    expect(where.needs_review).toBe(true);
  });

  it("filters to tracked categories when spend_class=tracked", async () => {
    mocks.catFindMany.mockResolvedValue([
      { name: "Savings & Investments", excluded_from_spend: true },
    ]);
    mocks.txFindMany.mockResolvedValue([]);
    mocks.txCount.mockResolvedValue(0);

    await listTransactions({
      period: "2026-11",
      spend_class: "tracked",
      limit: 10,
      offset: 0,
    });

    const where = mocks.txFindMany.mock.calls[0][0].where;
    expect(where.is_cc_payment).toBe(false);
    expect(where.category).toEqual({ in: ["Savings & Investments"] });
  });
});

describe("getTracked", () => {
  it("totals excluded-category rows and exposes the category breakdown", async () => {
    mocks.catFindMany.mockResolvedValue([
      { name: "Savings & Investments", excluded_from_spend: true },
    ]);
    mocks.txFindMany
      .mockResolvedValueOnce([
        row({
          amount: 5000,
          category: "Savings & Investments",
          merchant: "Zerodha",
        }),
      ])
      .mockResolvedValueOnce([]);
    mocks.txCount.mockResolvedValue(1);

    const result = await getTracked({
      period: "2026-11",
      limit: 10,
      offset: 0,
    });

    expect(result.spend_class).toBe("tracked");
    expect(result.total).toBe(5000);
    expect(result.real_total).toBe(5000);
    expect(result.emi_total).toBe(0);
    expect(result.by_category[0]).toEqual({
      category: "Savings & Investments",
      total: 5000,
      count: 1,
    });
    expect(result.transactions[0].counts_toward_spend).toBe(false);
  });

  it("refuses to return a category that is not excluded from spend", async () => {
    mocks.catFindMany.mockResolvedValue([
      { name: "Savings & Investments", excluded_from_spend: true },
    ]);
    mocks.txFindMany.mockResolvedValue([]);
    mocks.txCount.mockResolvedValue(0);

    await getTracked({
      period: "2026-11",
      category: "Food & Dining",
      limit: 10,
      offset: 0,
    });

    expect(mocks.txFindMany.mock.calls[0][0].where.category).toEqual({
      in: [],
    });
  });
});

describe("createTransaction", () => {
  const input = {
    amount: 500,
    merchant: "Swiggy",
    date: "2026-11-15",
    category: "Food & Dining",
    subcategory: "Delivery",
    is_cc_payment: false,
  };

  it("refuses an exact duplicate", async () => {
    mocks.catFindFirst.mockResolvedValue({
      id: "cat-food",
      name: "Food & Dining",
    });
    mocks.txFindFirst.mockResolvedValue({ id: "existing" });

    await expect(createTransaction(input)).rejects.toMatchObject({
      status: 409,
      code: "duplicate_transaction",
    });
    expect(mocks.txCreate).not.toHaveBeenCalled();
  });

  it("creates with source=api and resolves category ids", async () => {
    mocks.catFindFirst
      .mockResolvedValueOnce({ id: "cat-food", name: "Food & Dining" })
      .mockResolvedValueOnce({ id: "sub-delivery", name: "Delivery" });
    mocks.txFindFirst.mockResolvedValue(null);
    mocks.txCreate.mockResolvedValue(row());

    const created = await createTransaction(input);

    const data = mocks.txCreate.mock.calls[0][0].data;
    expect(data.source).toBe("api");
    expect(data.categoryId).toBe("cat-food");
    expect(data.subcategoryId).toBe("sub-delivery");
    expect(created.id).toBe("11111111-1111-4111-8111-111111111111");
  });
});
