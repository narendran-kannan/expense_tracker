/**
 * DTO mappers + the redaction allow-list for agent responses.
 *
 * Every outward-facing object is constructed explicitly here. Nothing is spread
 * from a Prisma row, which is what guarantees `email_message_id`, `snapshot`
 * internals, and other pipeline-only fields can never leak through a new route
 * or tool.
 */
import { effectiveSpend, outstandingAmount } from "@/lib/recoverable";
import { isCountedSpend } from "@/lib/spend";

export interface RepaymentLike {
  id: string;
  amount: number;
  date: Date;
  note: string | null;
  created_at?: Date;
}

export interface TransactionLike {
  id: string;
  amount: number;
  merchant: string;
  date: Date;
  category: string;
  subcategoryRef?: { name: string } | null;
  is_cc_payment: boolean;
  confidence_score: number;
  needs_review: boolean;
  remarks: string | null;
  source: string;
  recoverable_amount: number | null;
  counterparty: string | null;
  recovery_status: string | null;
  group_id: string | null;
  is_emi: boolean;
  emi_tenure_months: number | null;
  emi_monthly_amount: number | null;
  emi_start_date: Date | null;
  repayments?: RepaymentLike[];
  created_at: Date;
  updated_at: Date;
}

export interface RepaymentDTO {
  id: string;
  amount: number;
  date: string;
  note: string | null;
}

export interface TransactionDTO {
  id: string;
  amount: number;
  merchant: string;
  date: string;
  category: string;
  subcategory: string | null;
  is_cc_payment: boolean;
  needs_review: boolean;
  confidence_score: number;
  remarks: string | null;
  source: string;
  is_emi: boolean;
  emi_tenure_months: number | null;
  emi_monthly_amount: number | null;
  emi_start_date: string | null;
  recoverable_amount: number | null;
  counterparty: string | null;
  recovery_status: string | null;
  outstanding_recoverable: number;
  group_id: string | null;
  repayments: RepaymentDTO[];
  effective_spend: number;
  counts_toward_spend: boolean;
  created_at: string;
  updated_at: string;
}

function repaymentDTO(repayment: RepaymentLike): RepaymentDTO {
  return {
    id: repayment.id,
    amount: repayment.amount,
    date: repayment.date.toISOString(),
    note: repayment.note,
  };
}

export function toTransactionDTO(
  tx: TransactionLike,
  excluded: ReadonlySet<string> = new Set()
): TransactionDTO {
  const repayments = (tx.repayments ?? []).map(repaymentDTO);

  return {
    id: tx.id,
    amount: tx.amount,
    merchant: tx.merchant,
    date: tx.date.toISOString(),
    category: tx.category,
    subcategory: tx.subcategoryRef?.name ?? null,
    is_cc_payment: tx.is_cc_payment,
    needs_review: tx.needs_review,
    confidence_score: tx.confidence_score,
    remarks: tx.remarks,
    source: tx.source,
    is_emi: tx.is_emi,
    emi_tenure_months: tx.emi_tenure_months,
    emi_monthly_amount: tx.emi_monthly_amount,
    emi_start_date: tx.emi_start_date?.toISOString() ?? null,
    recoverable_amount: tx.recoverable_amount,
    counterparty: tx.counterparty,
    recovery_status: tx.recovery_status,
    outstanding_recoverable: outstandingAmount({
      amount: tx.amount,
      recoverable_amount: tx.recoverable_amount,
      recovery_status: tx.recovery_status,
      repayments: tx.repayments,
    }),
    group_id: tx.group_id,
    repayments,
    effective_spend: round2(
      effectiveSpend({
        amount: tx.amount,
        recoverable_amount: tx.recoverable_amount,
        recovery_status: tx.recovery_status,
        repayments: tx.repayments,
        is_emi: tx.is_emi,
        emi_tenure_months: tx.emi_tenure_months,
        emi_monthly_amount: tx.emi_monthly_amount,
        emi_start_date: tx.emi_start_date,
        date: tx.date,
      })
    ),
    counts_toward_spend: isCountedSpend(tx, excluded),
    created_at: tx.created_at.toISOString(),
    updated_at: tx.updated_at.toISOString(),
  };
}

export interface BudgetLike {
  id: string;
  amount: number;
  start_month: number;
  start_year: number;
  created_at: Date;
  updated_at: Date;
}

export interface BudgetDTO {
  id: string;
  amount: number;
  /** 1-12, for API consumers. */
  month: number;
  year: number;
  /** 0-11, the stored representation. */
  start_month: number;
  start_year: number;
  created_at: string;
  updated_at: string;
}

export function toBudgetDTO(budget: BudgetLike): BudgetDTO {
  return {
    id: budget.id,
    amount: budget.amount,
    month: budget.start_month + 1,
    year: budget.start_year,
    start_month: budget.start_month,
    start_year: budget.start_year,
    created_at: budget.created_at.toISOString(),
    updated_at: budget.updated_at.toISOString(),
  };
}

export interface CategoryLike {
  id: string;
  name: string;
  excluded_from_spend: boolean;
  children: { id: string; name: string }[];
}

export interface CategoryDTO {
  id: string;
  name: string;
  excluded_from_spend: boolean;
  subcategories: { id: string; name: string }[];
}

export function toCategoryDTO(category: CategoryLike): CategoryDTO {
  return {
    id: category.id,
    name: category.name,
    excluded_from_spend: category.excluded_from_spend,
    subcategories: category.children.map((child) => ({
      id: child.id,
      name: child.name,
    })),
  };
}

export interface IgnoredLike {
  id: string;
  amount: number;
  merchant: string;
  date: Date;
  category: string;
  is_cc_payment: boolean;
  match_fingerprint: boolean;
  source: string;
  original_transaction_id: string | null;
  created_at: Date;
  days_left: number;
}

export interface IgnoredDTO {
  id: string;
  amount: number;
  merchant: string;
  date: string;
  category: string;
  is_cc_payment: boolean;
  match_fingerprint: boolean;
  source: string;
  original_transaction_id: string | null;
  created_at: string;
  days_left: number;
}

export function toIgnoredDTO(row: IgnoredLike): IgnoredDTO {
  return {
    id: row.id,
    amount: row.amount,
    merchant: row.merchant,
    date: row.date.toISOString(),
    category: row.category,
    is_cc_payment: row.is_cc_payment,
    match_fingerprint: row.match_fingerprint,
    source: row.source,
    original_transaction_id: row.original_transaction_id,
    created_at: row.created_at.toISOString(),
    days_left: row.days_left,
  };
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
