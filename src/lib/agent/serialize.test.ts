import { describe, it, expect } from "vitest";
import {
  toBudgetDTO,
  toIgnoredDTO,
  toTransactionDTO,
  type TransactionLike,
} from "./serialize";

function tx(partial: Partial<TransactionLike> = {}): TransactionLike {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    amount: 1000,
    merchant: "Swiggy",
    date: new Date(2026, 10, 15),
    category: "Food & Dining",
    subcategoryRef: { name: "Delivery" },
    is_cc_payment: false,
    confidence_score: 0.95,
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
    created_at: new Date(2026, 10, 15),
    updated_at: new Date(2026, 10, 16),
    ...partial,
  };
}

describe("toTransactionDTO", () => {
  it("never exposes email_message_id or snapshot internals", () => {
    const row = {
      ...tx(),
      email_message_id: "18f0c2deadbeef",
      snapshot: { secret: "raw email body" },
    } as TransactionLike & {
      email_message_id: string;
      snapshot: { secret: string };
    };

    const dto = toTransactionDTO(row);
    expect(dto).not.toHaveProperty("email_message_id");
    expect(dto).not.toHaveProperty("snapshot");
    expect(JSON.stringify(dto)).not.toContain("18f0c2deadbeef");
    expect(JSON.stringify(dto)).not.toContain("raw email body");
  });

  it("reuses effectiveSpend for a partially repaid recoverable", () => {
    const dto = toTransactionDTO(
      tx({
        amount: 4000,
        recoverable_amount: 3000,
        recovery_status: "partial",
        counterparty: "Rahul",
        repayments: [
          { id: "r1", amount: 1000, date: new Date(2026, 10, 20), note: null },
        ],
      })
    );

    // 4000 - 1000 repaid = 3000 still out of pocket.
    expect(dto.effective_spend).toBe(3000);
    expect(dto.outstanding_recoverable).toBe(2000);
    expect(dto.counts_toward_spend).toBe(true);
  });

  it("uses the first EMI installment for the purchase row", () => {
    const dto = toTransactionDTO(
      tx({
        amount: 12000,
        is_emi: true,
        emi_tenure_months: 12,
        emi_monthly_amount: 1000,
        emi_start_date: new Date(2026, 10, 5),
      })
    );

    expect(dto.effective_spend).toBe(1000);
    expect(dto.is_emi).toBe(true);
  });

  it("flags CC payments and excluded categories as not counted", () => {
    expect(toTransactionDTO(tx({ is_cc_payment: true })).counts_toward_spend).toBe(
      false
    );
    expect(
      toTransactionDTO(tx({ category: "Savings & Investments" }), new Set(["Savings & Investments"]))
        .counts_toward_spend
    ).toBe(false);
  });
});

describe("other DTOs", () => {
  it("converts stored 0-11 budget month to API 1-12", () => {
    const dto = toBudgetDTO({
      id: "b1",
      amount: 50000,
      start_month: 10,
      start_year: 2026,
      created_at: new Date(2026, 10, 1),
      updated_at: new Date(2026, 10, 2),
    });
    expect(dto.month).toBe(11);
    expect(dto.start_month).toBe(10);
  });

  it("does not expose the ignored snapshot", () => {
    const dto = toIgnoredDTO({
      id: "i1",
      amount: 100,
      merchant: "Cafe",
      date: new Date(2026, 10, 1),
      category: "Food & Dining",
      is_cc_payment: false,
      match_fingerprint: false,
      source: "email",
      original_transaction_id: "original-tx",
      created_at: new Date(2026, 10, 2),
      days_left: 12,
    });
    expect(dto).not.toHaveProperty("snapshot");
    expect(dto.days_left).toBe(12);
    expect(dto.original_transaction_id).toBe("original-tx");
  });
});
