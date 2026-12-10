import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  fixConfigUpsert,
  transactionFindMany,
  transactionFindUnique,
  transactionUpdate,
  monthlyFixRunCreate,
  monthlyFixRunUpdate,
  monthlyFixRunUpdateMany,
  fixProposalFindUnique,
  fixProposalFindMany,
  fixProposalUpdate,
  categoryFindFirst,
  categoryFindMany,
  categoryRuleFindUnique,
  auditCreate,
  generateObjectMock,
  fixesModelMock,
} = vi.hoisted(() => ({
  fixConfigUpsert: vi.fn(),
  transactionFindMany: vi.fn(),
  transactionFindUnique: vi.fn(),
  transactionUpdate: vi.fn(),
  monthlyFixRunCreate: vi.fn(),
  monthlyFixRunUpdate: vi.fn(),
  monthlyFixRunUpdateMany: vi.fn(),
  fixProposalFindUnique: vi.fn(),
  fixProposalFindMany: vi.fn(),
  fixProposalUpdate: vi.fn(),
  categoryFindFirst: vi.fn(),
  categoryFindMany: vi.fn(),
  categoryRuleFindUnique: vi.fn(),
  auditCreate: vi.fn(),
  generateObjectMock: vi.fn(),
  fixesModelMock: vi.fn(() => "fix-model"),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    fixConfig: { upsert: fixConfigUpsert },
    transaction: {
      findMany: transactionFindMany,
      findUnique: transactionFindUnique,
      update: transactionUpdate,
    },
    monthlyFixRun: {
      create: monthlyFixRunCreate,
      update: monthlyFixRunUpdate,
      updateMany: monthlyFixRunUpdateMany,
    },
    fixProposal: {
      findUnique: fixProposalFindUnique,
      findMany: fixProposalFindMany,
      update: fixProposalUpdate,
    },
    category: { findFirst: categoryFindFirst, findMany: categoryFindMany },
    categoryRule: { findUnique: categoryRuleFindUnique },
    auditLog: { create: auditCreate },
  },
}));

vi.mock("@/lib/ai", () => ({
  fixesModel: fixesModelMock,
  extractionModel: vi.fn(() => "extraction-model"),
  insightsModel: vi.fn(() => "insights-model"),
}));

vi.mock("ai", () => ({
  generateObject: (...args: unknown[]) => generateObjectMock(...args),
}));

import { normalizeMerchantKey } from "./fix-rules";
import { fixOperationsSchema } from "./schemas";
import { redactedTransaction } from "./audit";
import { runMonthlyFix, modelOpChanges, applyProposal } from "./month-fix";

type ModelTx = Parameters<typeof modelOpChanges>[0];

function tx(overrides: Partial<ModelTx>): ModelTx {
  return {
    category: "Other",
    is_cc_payment: false,
    subcategoryRef: null,
    ...overrides,
  } as ModelTx;
}

describe("normalizeMerchantKey", () => {
  it("lowercases and collapses whitespace", () => {
    expect(normalizeMerchantKey("  AIRTEL Pvt   Ltd ")).toBe("airtel pvt ltd");
  });

  it("keeps name variants distinct", () => {
    expect(normalizeMerchantKey("Airtel")).not.toBe(
      normalizeMerchantKey("Airtel Pvt Ltd")
    );
  });
});

describe("fixOperationsSchema", () => {
  it("accepts a valid recategorize + delete payload", () => {
    const result = fixOperationsSchema.safeParse({
      recategorize: [
        {
          id: "tx1",
          category: "Bills & Utilities",
          subcategory: "Rent",
          reason: "rent",
          confidence: 0.95,
        },
      ],
      delete_ids: [{ id: "tx2", reason: "dupe", confidence: 0.97 }],
    });
    expect(result.success).toBe(true);
  });

  it("rejects confidence above 1", () => {
    const result = fixOperationsSchema.safeParse({
      recategorize: [],
      delete_ids: [{ id: "tx", reason: "dupe", confidence: 1.5 }],
    });
    expect(result.success).toBe(false);
  });
});

describe("redactedTransaction", () => {
  it("exposes only the allow-listed fields, never email ids", () => {
    const redacted = redactedTransaction({
      merchant: "Airtel",
      amount: 499,
      date: new Date("2026-12-01T00:00:00Z"),
      category: "Bills & Utilities",
      subcategory: "Mobile Recharge",
      is_cc_payment: false,
    });
    expect(Object.keys(redacted).sort()).toEqual([
      "amount",
      "category",
      "date",
      "is_cc_payment",
      "merchant",
      "subcategory",
    ]);
    expect(redacted).not.toHaveProperty("email_message_id");
    expect(redacted.date).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("modelOpChanges", () => {
  it("rejects a no-op re-assertion of the current values", () => {
    expect(
      modelOpChanges(
        tx({
          category: "Credit Card Payment",
          is_cc_payment: true,
        }),
        { category: "Credit Card Payment", is_cc_payment: true }
      )
    ).toBe(false);
  });

  it("accepts a real category change", () => {
    expect(
      modelOpChanges(tx({ category: "Other" }), {
        category: "Bills & Utilities",
      })
    ).toBe(true);
  });

  it("treats a null subcategory as 'no change' (matches apply semantics)", () => {
    expect(
      modelOpChanges(
        tx({
          category: "Food & Dining",
          subcategoryRef: { name: "Restaurants" } as ModelTx["subcategoryRef"],
        }),
        { subcategory: null }
      )
    ).toBe(false);
  });

  it("accepts a real subcategory change", () => {
    expect(
      modelOpChanges(
        tx({
          category: "Food & Dining",
          subcategoryRef: { name: "Restaurants" } as ModelTx["subcategoryRef"],
        }),
        { subcategory: "Delivery" }
      )
    ).toBe(true);
  });

  it("accepts flipping is_cc_payment", () => {
    expect(
      modelOpChanges(tx({ category: "Other", is_cc_payment: false }), {
        is_cc_payment: true,
      })
    ).toBe(true);
  });
});

describe("applyProposal — review approve", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    categoryFindFirst.mockResolvedValue({ id: "cat-1" });
    transactionUpdate.mockResolvedValue({});
    fixProposalUpdate.mockResolvedValue({});
    monthlyFixRunUpdateMany.mockResolvedValue({ count: 1 });
    auditCreate.mockResolvedValue({});
    fixProposalFindUnique.mockResolvedValue({
      id: "p1",
      run_id: "r1",
      transaction_id: "t1",
      op: "recategorize",
      before: {
        merchant: "LANDLORD RAJESH",
        amount: 45000,
        date: "2026-12-01T00:00:00.000Z",
        category: "Transfer",
        subcategory: "Friends",
        is_cc_payment: false,
      },
      after: {
        merchant: "LANDLORD RAJESH",
        amount: 45000,
        date: "2026-12-01T00:00:00.000Z",
        category: "Bills & Utilities",
        subcategory: "Rent",
        is_cc_payment: false,
      },
      reason: "rent",
      confidence: 0.97,
      status: "pending",
      created_at: new Date("2026-12-10T00:00:00Z"),
    });
    transactionFindUnique.mockResolvedValue({
      id: "t1",
      merchant: "LANDLORD RAJESH",
      amount: 45000,
      date: new Date("2026-12-01T00:00:00Z"),
      category: "Transfer",
      is_cc_payment: false,
      subcategoryRef: { name: "Friends" },
      repayments: [],
    });
  });

  it("applies the category, clears needs_review, and audits it", async () => {
    const result = await applyProposal("p1");

    expect(result?.status).toBe("applied");
    expect(transactionUpdate).toHaveBeenCalledWith({
      where: { id: "t1" },
      data: expect.objectContaining({
        category: "Bills & Utilities",
        categoryId: "cat-1",
        subcategoryId: "cat-1",
        needs_review: false,
      }),
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actor: "monthly-fix",
        actor_type: "system",
        action: "recategorize",
        target_id: "t1",
      }),
    });
    expect(fixProposalUpdate).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: expect.objectContaining({ status: "applied" }),
    });
  });
});

describe("runMonthlyFix — rejected ops stay suppressed", () => {
  const txRow = {
    id: "t1",
    merchant: "Netflix India",
    amount: 649,
    date: new Date("2026-12-03T00:30:00Z"),
    category: "Entertainment",
    is_cc_payment: false,
    needs_review: true,
    is_emi: false,
    recoverable_amount: null,
    subcategoryRef: { name: "Streaming" },
    repayments: [],
  };
  const baseRun = {
    id: "run-2",
    status: "running",
    apply_mode: "review",
    month: 11,
    year: 2026,
    model: "fix-model",
    prompt_hash: null,
    tx_count: 1,
    rule_hits: 0,
    model_ops: 0,
    applied: 0,
    started_at: new Date(),
    finished_at: null,
    error: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fixConfigUpsert.mockResolvedValue({ apply_mode: "review", prompt: null });
    transactionFindMany.mockResolvedValue([txRow]);
    monthlyFixRunCreate.mockResolvedValue(baseRun);
    monthlyFixRunUpdate.mockImplementation(async ({ data }) => ({
      ...baseRun,
      ...data,
    }));
    categoryRuleFindUnique.mockResolvedValue(null);
    categoryFindMany.mockResolvedValue([]);
    // The model again proposes deleting the row, plus a no-op recategorize.
    generateObjectMock.mockResolvedValue({
      object: {
        recategorize: [
          {
            id: "t1",
            category: "Entertainment",
            subcategory: "Streaming",
            reason: "already correct",
            confidence: 0.5,
          },
        ],
        delete_ids: [{ id: "t1", reason: "duplicate", confidence: 0.99 }],
      },
    });
    fixProposalFindMany.mockResolvedValue([
      { transaction_id: "t1", op: "delete" },
    ]);
  });

  it("asks for recent rejections for exactly these transactions", async () => {
    await runMonthlyFix({ dryRun: true });

    expect(fixProposalFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "rejected",
          transaction_id: { in: ["t1"] },
        }),
      })
    );
  });

  it("marks the previously rejected delete as skipped instead of re-proposing", async () => {
    const result = await runMonthlyFix({ dryRun: true });

    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({
      op: "delete",
      transaction_id: "t1",
      status: "skipped",
    });
    expect(result.proposals[0].reason).toContain("previously rejected");
    // and nothing was applied
    expect(transactionUpdate).not.toHaveBeenCalled();
  });
});

describe("runMonthlyFix — empty month", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixConfigUpsert.mockResolvedValue({ apply_mode: "review", prompt: null });
    monthlyFixRunCreate.mockImplementation(async ({ data }) => ({
      id: "run-1",
      status: "completed",
      apply_mode: data.apply_mode,
      month: data.month,
      year: data.year,
      model: data.model,
      prompt_hash: null,
      tx_count: 0,
      rule_hits: 0,
      model_ops: 0,
      applied: 0,
      started_at: new Date(),
      finished_at: new Date(),
      error: null,
    }));
  });

  it("returns early without calling the model", async () => {
    transactionFindMany.mockResolvedValueOnce([]);

    const result = await runMonthlyFix({ dryRun: false });

    expect(result.run.tx_count).toBe(0);
    expect(result.proposals).toEqual([]);
    expect(generateObjectMock).not.toHaveBeenCalled();
  });
});
