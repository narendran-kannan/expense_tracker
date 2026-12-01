/**
 * Single service layer behind both agent surfaces (REST + MCP).
 *
 * Route handlers and MCP tools never touch Prisma themselves; they call these
 * functions. All money math is imported from the existing pure modules
 * (`effectiveSpend`, `outstandingAmount`, `emi*`, `overage*`), so an agent can
 * never drift from what the dashboard shows.
 */
import { prisma } from "@/lib/prisma";
import { periodBounds, periodKey, periodLabel, type Period } from "@/lib/insights-period";
import { computeInsightStats } from "@/lib/insights-stats";
import type { InsightResult } from "@/lib/insights-config";
import {
  getCachedInsightForPeriod,
  getInsightsForPeriod,
} from "@/lib/insights-service";
import {
  emiInstallmentDay,
  emiInstallmentForMonth,
  emiProgress,
  emiSchedule,
  emiScheduleMonths,
  expandTransactionsForRange,
  hasVirtualInstallmentForMonth,
  installmentIndexForMonth,
  isEmi,
} from "@/lib/emi";
import {
  RECOVERY_STATUS,
  computeRecoveryStatus,
  effectiveSpend,
  isRecoveryStatus,
  outstandingAmount,
  sumRepayments,
  type RecoveryStatus,
} from "@/lib/recoverable";
import { isCountedSpend, isTrackedNotCounted } from "@/lib/spend";
import {
  computeOverageStatus,
  grossOverage,
  outstandingOverage,
  overageDrift,
  sumPayments,
} from "@/lib/overage";
import { DEFAULT_CATEGORIES } from "@/lib/categories";
import {
  ignoredDayRange,
  ignoredDaysLeft,
  toIgnoredSnapshot,
} from "@/lib/ignore";
import type { Prisma } from "@/generated/prisma/client";
import {
  resolvePeriod,
  resolveRange,
  toInternalMonth,
  type BulkCategorizeInput,
  type CreateTransactionInput,
  type ListTransactionsInput,
  type UpdateTransactionInput,
} from "./schemas";
import { conflict, notFound } from "./errors";
import {
  round2,
  toBudgetDTO,
  toCategoryDTO,
  toIgnoredDTO,
  toTransactionDTO,
  type CategoryLike,
} from "./serialize";

const TX_INCLUDE = {
  subcategoryRef: { select: { name: true } },
  repayments: { orderBy: { date: "asc" } },
} satisfies Prisma.TransactionInclude;

export async function excludedCategoryNames(): Promise<Set<string>> {
  const rows = await prisma.category.findMany({
    where: { parentId: null, excluded_from_spend: true },
    select: { name: true },
  });
  return new Set(rows.map((row) => row.name));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listTransactions(input: ListTransactionsInput) {
  const { from, to } = resolveRange(input);
  const excluded = await excludedCategoryNames();

  const where: Prisma.TransactionWhereInput = { date: { gte: from, lte: to } };
  if (input.category) where.category = input.category;
  if (input.merchant) {
    where.merchant = { contains: input.merchant, mode: "insensitive" };
  }
  if (input.needs_review !== undefined) where.needs_review = input.needs_review;

  if (input.spend_class === "tracked") {
    where.is_cc_payment = false;
    if (!input.category) where.category = { in: [...excluded] };
  } else if (input.spend_class === "counted") {
    where.is_cc_payment = false;
    if (!input.category) where.category = { notIn: [...excluded] };
  } else if (input.spend_class === "cc_payment") {
    where.is_cc_payment = true;
  }

  if (input.is_cc_payment !== undefined) {
    where.is_cc_payment = input.is_cc_payment;
  }

  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      include: TX_INCLUDE,
      orderBy: [{ date: "desc" }, { created_at: "desc" }],
      take: input.limit,
      skip: input.offset,
    }),
    prisma.transaction.count({ where }),
  ]);

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    spend_class: input.spend_class ?? "all",
    pagination: {
      total,
      limit: input.limit,
      offset: input.offset,
      has_more: input.offset + rows.length < total,
    },
    transactions: rows.map((row) => toTransactionDTO(row, excluded)),
  };
}

export async function getTransaction(id: string) {
  const [row, excluded] = await Promise.all([
    prisma.transaction.findUnique({ where: { id }, include: TX_INCLUDE }),
    excludedCategoryNames(),
  ]);
  if (!row) throw notFound("Transaction");
  return toTransactionDTO(row, excluded);
}

export interface TrackedEmiInstallment {
  id: string;
  source_id: string;
  amount: number;
  merchant: string;
  date: string;
  category: string;
  subcategory: string | null;
  installment_number: number;
  tenure_months: number;
  is_emi_installment: true;
}

/**
 * "Tracked, not counted" expenses: transactions in categories flagged
 * `excluded_from_spend` (e.g. Savings & Investments). This mirrors the
 * dashboard's /tracked page: real rows via `effectiveSpend`, plus virtual EMI
 * installments for excluded categories.
 */
export async function getTracked(input: ListTransactionsInput) {
  const { from, to } = resolveRange(input);
  const excluded = await excludedCategoryNames();
  const categoryFilter = input.category;
  const merchantFilter = input.merchant?.toLowerCase() ?? null;
  const categoryWhere: Prisma.StringFilter | string = categoryFilter
    ? excluded.has(categoryFilter)
      ? categoryFilter
      : { in: [] }
    : { in: [...excluded] };

  const where: Prisma.TransactionWhereInput = {
    date: { gte: from, lte: to },
    is_cc_payment: false,
    category: categoryWhere,
  };
  if (input.merchant) {
    where.merchant = { contains: input.merchant, mode: "insensitive" };
  }
  if (input.needs_review !== undefined) where.needs_review = input.needs_review;

  const [rows, total, emiCandidates] = await Promise.all([
    prisma.transaction.findMany({
      where,
      include: TX_INCLUDE,
      orderBy: [{ date: "desc" }, { created_at: "desc" }],
      take: input.limit,
      skip: input.offset,
    }),
    prisma.transaction.count({ where }),
    prisma.transaction.findMany({
      where: {
        is_emi: true,
        is_cc_payment: false,
        emi_start_date: { lt: to },
        category: categoryWhere,
      },
      include: { subcategoryRef: { select: { name: true } } },
    }),
  ]);

  const emiInstallments: TrackedEmiInstallment[] = [];
  for (const tx of emiCandidates) {
    if (!isTrackedNotCounted(tx, excluded)) continue;
    if (merchantFilter && !tx.merchant.toLowerCase().includes(merchantFilter)) {
      continue;
    }
    if (
      input.needs_review !== undefined &&
      tx.needs_review !== input.needs_review
    ) {
      continue;
    }

    for (const { month, year, index } of emiScheduleMonths(tx)) {
      if (index === 0) continue;
      const date = new Date(year, month, Math.min(emiInstallmentDay(tx), 28));
      if (date < from || date > to) continue;
      const amount = emiInstallmentForMonth(tx, month, year);
      if (amount <= 0) continue;

      emiInstallments.push({
        id: `emi-${tx.id}-${index}`,
        source_id: tx.id,
        amount: round2(amount),
        merchant: tx.merchant,
        date: date.toISOString(),
        category: tx.category,
        subcategory: tx.subcategoryRef?.name ?? null,
        installment_number: index + 1,
        tenure_months: tx.emi_tenure_months as number,
        is_emi_installment: true,
      });
    }
  }
  emiInstallments.sort((a, b) => a.date.localeCompare(b.date));

  const byCategory = new Map<string, { total: number; count: number }>();
  const addTotal = (category: string, amount: number) => {
    const entry = byCategory.get(category) ?? { total: 0, count: 0 };
    entry.total += amount;
    entry.count += 1;
    byCategory.set(category, entry);
  };

  let realTotal = 0;
  for (const row of rows) {
    const spend = effectiveSpend(row);
    realTotal += spend;
    addTotal(row.category, spend);
  }

  let emiTotal = 0;
  for (const installment of emiInstallments) {
    emiTotal += installment.amount;
    addTotal(installment.category, installment.amount);
  }

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    spend_class: "tracked" as const,
    total: round2(realTotal + emiTotal),
    real_total: round2(realTotal),
    emi_total: round2(emiTotal),
    pagination: {
      total,
      limit: input.limit,
      offset: input.offset,
      has_more: input.offset + rows.length < total,
    },
    by_category: [...byCategory.entries()]
      .map(([category, value]) => ({
        category,
        total: round2(value.total),
        count: value.count,
      }))
      .sort((a, b) => b.total - a.total),
    transactions: rows.map((row) => toTransactionDTO(row, excluded)),
    emi_installments: emiInstallments,
  };
}

/**
 * Richer than `computeInsightStats`: it also reports the tracked-not-counted,
 * CC-payment, pending-review and recoverable buckets so an agent can explain
 * why a number is what it is.
 */
export async function getSummary(input: {
  period?: string;
  month?: number;
  year?: number;
}) {
  const period = resolvePeriod(input);
  const bounds = periodBounds(period);

  const [stats, rows, excluded] = await Promise.all([
    computeInsightStats(period),
    prisma.transaction.findMany({
      where: {
        OR: [
          { date: { gte: bounds.start, lte: bounds.end } },
          { is_emi: true, emi_start_date: { lt: bounds.start } },
        ],
      },
      select: {
        amount: true,
        merchant: true,
        category: true,
        date: true,
        is_cc_payment: true,
        needs_review: true,
        recoverable_amount: true,
        recovery_status: true,
        repayments: { select: { amount: true } },
        is_emi: true,
        emi_tenure_months: true,
        emi_monthly_amount: true,
        emi_start_date: true,
      },
    }),
    excludedCategoryNames(),
  ]);

  const expanded = expandTransactionsForRange(
    rows,
    bounds.start,
    bounds.end
  );

  let countedSpend = 0;
  let trackedNotCounted = 0;
  let ccPayments = 0;
  let pendingReview = 0;
  let recoverableOutstanding = 0;
  let trackedCount = 0;
  const trackedByCategory = new Map<string, { total: number; count: number }>();
  const trackedByMerchant = new Map<string, { total: number; count: number }>();

  for (const tx of expanded) {
    if (tx.is_cc_payment) {
      ccPayments += tx.amount;
      continue;
    }
    if (tx.needs_review) {
      pendingReview += tx.amount;
      continue;
    }
    if (isTrackedNotCounted(tx, excluded)) {
      const spend = effectiveSpend(tx);
      trackedNotCounted += spend;
      trackedCount += 1;

      const categoryEntry = trackedByCategory.get(tx.category) ?? {
        total: 0,
        count: 0,
      };
      categoryEntry.total += spend;
      categoryEntry.count += 1;
      trackedByCategory.set(tx.category, categoryEntry);

      const merchantEntry = trackedByMerchant.get(tx.merchant) ?? {
        total: 0,
        count: 0,
      };
      merchantEntry.total += spend;
      merchantEntry.count += 1;
      trackedByMerchant.set(tx.merchant, merchantEntry);
      continue;
    }
    if (!isCountedSpend(tx, excluded)) continue;

    countedSpend += effectiveSpend(tx);
    recoverableOutstanding += outstandingAmount(tx);
  }

  const emiRows = rows.filter((row) => isEmi(row));
  let emiRecognized = 0;
  for (const row of emiRows) {
    if (!isCountedSpend(row, excluded)) continue;
    for (const { month, year } of emiScheduleMonths(row)) {
      const day = Math.min(emiInstallmentDay(row), 28);
      const installmentDate = new Date(year, month, day);
      if (installmentDate < bounds.start || installmentDate > bounds.end) {
        continue;
      }
      const amount = emiInstallmentForMonth(row, month, year);
      if (amount > 0) emiRecognized += amount;
    }
  }

  return {
    period: {
      type: period.type,
      key: periodKey(period),
      label: periodLabel(period),
      from: bounds.start.toISOString(),
      to: bounds.end.toISOString(),
    },
    totals: {
      counted_spend: round2(countedSpend),
      tracked_not_counted: round2(trackedNotCounted),
      cc_payments: round2(ccPayments),
      pending_review: round2(pendingReview),
      recoverable_outstanding: round2(recoverableOutstanding),
      emi_purchases: emiRows.length,
      emi_recognized: round2(emiRecognized),
      transaction_count: stats.txCount,
    },
    tracked: {
      total: round2(trackedNotCounted),
      transaction_count: trackedCount,
      by_category: [...trackedByCategory.entries()]
        .map(([category, value]) => ({
          category,
          total: round2(value.total),
          count: value.count,
        }))
        .sort((a, b) => b.total - a.total),
      top_merchants: [...trackedByMerchant.entries()]
        .map(([merchant, value]) => ({
          merchant,
          total: round2(value.total),
          count: value.count,
        }))
        .sort((a, b) => b.total - a.total)
        .slice(0, 10),
    },
    by_category: stats.byCategory,
    top_merchants: stats.topMerchants,
    comparison_deltas: stats.comparisonDeltas,
    anomalies: stats.anomalies,
    recurring_candidates: stats.recurringCandidates,
    by_month: stats.byMonth,
  };
}

export async function getInsights(input: {
  period?: string;
  month?: number;
  year?: number;
  force?: boolean;
}): Promise<InsightResult> {
  return getInsightsForPeriod(resolvePeriod(input), input.force ?? false);
}

export async function getCachedInsight(period: Period): Promise<InsightResult | null> {
  return getCachedInsightForPeriod(period);
}

export async function listBudgets() {
  const rows = await prisma.budget.findMany({
    orderBy: [{ start_year: "desc" }, { start_month: "desc" }],
  });
  return rows.map((row) => toBudgetDTO(row));
}

async function findBudgetForMonth(month: number, year: number) {
  return prisma.budget.findFirst({
    where: {
      OR: [
        { start_year: { lt: year } },
        { start_year: year, start_month: { lte: month } },
      ],
    },
    orderBy: [{ start_year: "desc" }, { start_month: "desc" }],
  });
}

/**
 * Effective spend for one month, matching the dashboard: counted real rows via
 * `effectiveSpend` plus virtual EMI installments that fall in the month.
 */
export async function effectiveSpendForMonth(
  month: number,
  year: number
): Promise<number> {
  const start = new Date(year, month, 1);
  const end = new Date(year, month + 1, 0, 23, 59, 59, 999);

  const [transactions, emiCandidates, excluded] = await Promise.all([
    prisma.transaction.findMany({
      where: { date: { gte: start, lte: end } },
      include: TX_INCLUDE,
    }),
    prisma.transaction.findMany({
      where: { is_emi: true, emi_start_date: { lt: start } },
      include: TX_INCLUDE,
    }),
    excludedCategoryNames(),
  ]);

  const txnSpend = transactions
    .filter((tx) => isCountedSpend(tx, excluded))
    .reduce((sum, tx) => sum + effectiveSpend(tx), 0);

  let emiSpend = 0;
  for (const tx of emiCandidates) {
    if (!hasVirtualInstallmentForMonth(tx, month, year)) continue;
    const index = installmentIndexForMonth(tx, month, year);
    const amount = emiInstallmentForMonth(tx, month, year);
    if (index <= 0 || amount <= 0) continue;
    if (!isCountedSpend(tx, excluded)) continue;
    emiSpend += amount;
  }

  return round2(txnSpend + emiSpend);
}

export async function getBudgetStatus(input: { month?: number; year?: number }) {
  const now = new Date();
  const apiMonth = input.month ?? now.getMonth() + 1;
  const year = input.year ?? now.getFullYear();
  const month = toInternalMonth(apiMonth);

  const [budget, spent, overage] = await Promise.all([
    findBudgetForMonth(month, year),
    effectiveSpendForMonth(month, year),
    prisma.budgetOverage.findUnique({
      where: { month_year: { month, year } },
      include: { payments: { orderBy: { date: "asc" } } },
    }),
  ]);

  const budgetAmount = budget?.amount ?? 0;
  const over = round2(Math.max(0, spent - budgetAmount));
  const remaining = round2(Math.max(0, budgetAmount - spent));

  let overageDTO = null;
  if (overage) {
    const gross = grossOverage({
      override_amount: overage.override_amount,
      computed_amount: overage.computed_amount,
      budget_amount: budgetAmount,
      spent_amount: spent,
    });
    const paid = sumPayments(overage.payments);
    overageDTO = {
      id: overage.id,
      gross_overage: round2(gross),
      computed_amount: overage.computed_amount,
      override_amount: overage.override_amount,
      owed_to: overage.owed_to,
      paid: round2(paid),
      outstanding: round2(
        outstandingOverage({
          override_amount: overage.override_amount,
          computed_amount: overage.computed_amount,
          budget_amount: budgetAmount,
          spent_amount: spent,
          payments: overage.payments,
        })
      ),
      drift: round2(
        overageDrift({
          override_amount: overage.override_amount,
          computed_amount: overage.computed_amount,
          budget_amount: budgetAmount,
          spent_amount: spent,
        })
      ),
      status: computeOverageStatus(gross, paid),
      payments: overage.payments.map((payment) => ({
        id: payment.id,
        amount: payment.amount,
        date: payment.date.toISOString(),
        note: payment.note,
        created_at: payment.created_at.toISOString(),
      })),
    };
  }

  return {
    month: apiMonth,
    year,
    budget: budget ? toBudgetDTO(budget) : null,
    spent,
    remaining,
    over,
    utilization_pct:
      budgetAmount > 0 ? round2((spent / budgetAmount) * 100) : null,
    overage: overageDTO,
  };
}

export interface RecoverableTransactionView {
  id: string;
  amount: number;
  merchant: string;
  date: string;
  category: string;
  subcategory: string | null;
  counterparty: string;
  recoverable_amount: number;
  recovery_status: RecoveryStatus;
  outstanding: number;
  repaid: number;
  repayments: { id: string; amount: number; date: string; note: string | null }[];
}

export interface CounterpartyGroup {
  counterparty: string;
  outstanding: number;
  total_lent: number;
  total_repaid: number;
  transactions: RecoverableTransactionView[];
}

export async function listRecoverables(): Promise<CounterpartyGroup[]> {
  const rows = await prisma.transaction.findMany({
    where: {
      recoverable_amount: { not: null },
      counterparty: { not: null },
    },
    orderBy: { date: "desc" },
    include: TX_INCLUDE,
  });

  const groups = new Map<string, CounterpartyGroup>();

  for (const tx of rows) {
    const counterparty = tx.counterparty ?? "Unknown";
    const status = isRecoveryStatus(tx.recovery_status)
      ? tx.recovery_status
      : RECOVERY_STATUS.PENDING;
    const recoverableAmount = tx.recoverable_amount ?? 0;
    const repaid = sumRepayments(tx.repayments);
    const outstanding = outstandingAmount({
      amount: tx.amount,
      recoverable_amount: recoverableAmount,
      recovery_status: status,
      repayments: tx.repayments,
    });

    const view: RecoverableTransactionView = {
      id: tx.id,
      amount: tx.amount,
      merchant: tx.merchant,
      date: tx.date.toISOString(),
      category: tx.category,
      subcategory: tx.subcategoryRef?.name ?? null,
      counterparty,
      recoverable_amount: recoverableAmount,
      recovery_status: status,
      outstanding: round2(outstanding),
      repaid: round2(repaid),
      repayments: tx.repayments.map((repayment) => ({
        id: repayment.id,
        amount: repayment.amount,
        date: repayment.date.toISOString(),
        note: repayment.note,
      })),
    };

    const group =
      groups.get(counterparty) ??
      ({
        counterparty,
        outstanding: 0,
        total_lent: 0,
        total_repaid: 0,
        transactions: [],
      } satisfies CounterpartyGroup);

    group.transactions.push(view);
    group.outstanding = round2(group.outstanding + outstanding);
    group.total_lent = round2(group.total_lent + recoverableAmount);
    group.total_repaid = round2(group.total_repaid + repaid);
    groups.set(counterparty, group);
  }

  return [...groups.values()].sort((a, b) => b.outstanding - a.outstanding);
}

export interface EmiView {
  id: string;
  amount: number;
  merchant: string;
  date: string;
  category: string;
  subcategory: string | null;
  tenure_months: number;
  monthly_amount: number;
  paid_count: number;
  remaining_count: number;
  paid_amount: number;
  remaining_amount: number;
  start_label: string;
  end_label: string;
  complete: boolean;
  schedule: {
    installment_number: number;
    month: number;
    year: number;
    label: string;
    amount: number;
    paid: boolean;
  }[];
}

function monthLabel(month: number, year: number): string {
  return new Date(year, month).toLocaleDateString("en-IN", {
    month: "short",
    year: "numeric",
  });
}

export async function listEmis(): Promise<EmiView[]> {
  const rows = await prisma.transaction.findMany({
    where: { is_emi: true },
    orderBy: { emi_start_date: "desc" },
    include: { subcategoryRef: { select: { name: true } } },
  });

  const now = new Date();
  const views = rows.map((tx): EmiView => {
    const progress = emiProgress(tx, now);
    return {
      id: tx.id,
      amount: tx.amount,
      merchant: tx.merchant,
      date: (tx.emi_start_date ?? tx.date).toISOString(),
      category: tx.category,
      subcategory: tx.subcategoryRef?.name ?? null,
      tenure_months: progress.tenure,
      monthly_amount: progress.monthly,
      paid_count: progress.paidCount,
      remaining_count: progress.remainingCount,
      paid_amount: progress.paidAmount,
      remaining_amount: progress.remainingAmount,
      start_label: monthLabel(progress.start.month, progress.start.year),
      end_label: monthLabel(progress.end.month, progress.end.year),
      complete: progress.complete,
      schedule: emiSchedule(tx, now).map((entry) => ({
        installment_number: entry.installmentNumber,
        month: entry.month,
        year: entry.year,
        label: monthLabel(entry.month, entry.year),
        amount: entry.amount,
        paid: entry.paid,
      })),
    };
  });

  return views.sort((a, b) => {
    if (a.complete !== b.complete) return a.complete ? 1 : -1;
    return b.date.localeCompare(a.date);
  });
}

export async function listCategories() {
  const rows = await prisma.category.findMany({
    where: { parentId: null },
    orderBy: { name: "asc" },
    include: { children: { orderBy: { name: "asc" } } },
  });

  if (rows.length === 0) {
    return DEFAULT_CATEGORIES.map((category) =>
      toCategoryDTO({
        id: "",
        name: category.name,
        excluded_from_spend: category.excludedFromSpend === true,
        children: (category.subcategories ?? []).map((name) => ({
          id: "",
          name,
        })),
      } satisfies CategoryLike)
    );
  }

  return rows.map((row) => toCategoryDTO(row));
}

export async function listIgnored(input: { limit: number; offset: number }) {
  const [rows, total] = await Promise.all([
    prisma.ignoredTransaction.findMany({
      orderBy: { created_at: "desc" },
      take: input.limit,
      skip: input.offset,
      select: {
        id: true,
        amount: true,
        merchant: true,
        date: true,
        category: true,
        is_cc_payment: true,
        match_fingerprint: true,
        source: true,
        original_transaction_id: true,
        created_at: true,
      },
    }),
    prisma.ignoredTransaction.count(),
  ]);

  return {
    pagination: {
      total,
      limit: input.limit,
      offset: input.offset,
      has_more: input.offset + rows.length < total,
    },
    ignored: rows.map((row) =>
      toIgnoredDTO({ ...row, days_left: ignoredDaysLeft(row.created_at) })
    ),
  };
}

// ---------------------------------------------------------------------------
// Writes (guarded — same invariants as the UI actions)
// ---------------------------------------------------------------------------

export async function resolveCategoryIds(
  categoryName: string,
  subcategoryName: string | null
): Promise<{ categoryId: string | null; subcategoryId: string | null }> {
  const parent = await prisma.category.findFirst({
    where: { name: categoryName, parentId: null },
  });
  if (!parent) return { categoryId: null, subcategoryId: null };

  let subcategoryId: string | null = null;
  if (subcategoryName) {
    const sub = await prisma.category.findFirst({
      where: { name: subcategoryName, parentId: parent.id },
    });
    subcategoryId = sub?.id ?? null;
  }

  return { categoryId: parent.id, subcategoryId };
}

async function recomputeRecoveryStatus(transactionId: string) {
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: { repayments: true },
  });
  if (!tx || tx.recoverable_amount == null) return;
  const current = isRecoveryStatus(tx.recovery_status)
    ? tx.recovery_status
    : null;
  const repaid = sumRepayments(tx.repayments);
  const next = computeRecoveryStatus(tx.recoverable_amount, repaid, current);
  if (next !== tx.recovery_status) {
    await prisma.transaction.update({
      where: { id: transactionId },
      data: { recovery_status: next },
    });
  }
}

async function loadTransactionDTO(id: string) {
  const [row, excluded] = await Promise.all([
    prisma.transaction.findUnique({ where: { id }, include: TX_INCLUDE }),
    excludedCategoryNames(),
  ]);
  if (!row) throw notFound("Transaction");
  return toTransactionDTO(row, excluded);
}

export async function createTransaction(input: CreateTransactionInput) {
  const category = input.category.trim();
  const merchant = input.merchant.trim();
  const date = new Date(input.date);

  const { categoryId, subcategoryId } = await resolveCategoryIds(
    category,
    input.subcategory ?? null
  );

  const duplicate = await prisma.transaction.findFirst({
    where: {
      amount: input.amount,
      merchant: { equals: merchant, mode: "insensitive" },
      date: ignoredDayRange(date),
    },
    select: { id: true },
  });
  if (duplicate) {
    throw conflict(
      "duplicate_transaction",
      "A transaction with the same amount, merchant and date already exists",
      { id: duplicate.id }
    );
  }

  const created = await prisma.transaction.create({
    data: {
      amount: input.amount,
      merchant,
      date,
      category,
      categoryId,
      subcategoryId,
      is_cc_payment: input.is_cc_payment,
      remarks: input.remarks ?? null,
      confidence_score: 1,
      needs_review: false,
      source: "api",
    },
    include: TX_INCLUDE,
  });

  return toTransactionDTO(created, await excludedCategoryNames());
}

export async function updateTransaction(
  id: string,
  input: UpdateTransactionInput
) {
  const existing = await prisma.transaction.findUnique({ where: { id } });
  if (!existing) throw notFound("Transaction");

  const updateData: Prisma.TransactionUncheckedUpdateInput = {};
  if (input.merchant !== undefined) updateData.merchant = input.merchant;
  if (input.amount !== undefined) updateData.amount = input.amount;
  if (input.date !== undefined) updateData.date = new Date(input.date);
  if (input.is_cc_payment !== undefined) {
    updateData.is_cc_payment = input.is_cc_payment;
  }
  if (input.remarks !== undefined) updateData.remarks = input.remarks;

  if (input.category !== undefined) {
    updateData.category = input.category;
    const { categoryId, subcategoryId } = await resolveCategoryIds(
      input.category,
      input.subcategory ?? null
    );
    updateData.categoryId = categoryId;
    updateData.subcategoryId = subcategoryId;
  } else if (input.subcategory !== undefined) {
    const { subcategoryId } = await resolveCategoryIds(
      existing.category,
      input.subcategory
    );
    updateData.subcategoryId = subcategoryId;
  }

  await prisma.transaction.update({ where: { id }, data: updateData });
  return loadTransactionDTO(id);
}

/**
 * Delete = soft delete. The tombstone keeps the overlapping Gmail search from
 * re-importing the source email. Never a hard delete.
 */
export async function softDeleteTransactions(
  ids: string[],
  options?: { matchFingerprint?: boolean }
): Promise<number> {
  if (ids.length === 0) return 0;

  const txns = await prisma.transaction.findMany({
    where: { id: { in: ids } },
    include: {
      subcategoryRef: { select: { name: true } },
      repayments: true,
    },
  });
  if (txns.length === 0) return 0;

  const matchFingerprint = options?.matchFingerprint === true;

  await prisma.ignoredTransaction.createMany({
    data: txns.map((tx) => ({
      email_message_id: tx.email_message_id,
      amount: tx.amount,
      merchant: tx.merchant,
      date: tx.date,
      category: tx.category,
      is_cc_payment: tx.is_cc_payment,
      match_fingerprint: matchFingerprint && Boolean(tx.email_message_id),
      reason: "Deleted by agent",
      source: tx.source,
      original_transaction_id: tx.id,
      snapshot: toIgnoredSnapshot(tx) as unknown as Prisma.InputJsonValue,
    })),
    skipDuplicates: true,
  });

  const { count } = await prisma.transaction.deleteMany({
    where: { id: { in: ids } },
  });

  const groupIds = new Set(
    txns.map((tx) => tx.group_id).filter((g): g is string => Boolean(g))
  );
  for (const groupId of groupIds) {
    const remaining = await prisma.transaction.findMany({
      where: { group_id: groupId },
      select: { id: true },
    });
    if (remaining.length <= 1) {
      await prisma.transaction.updateMany({
        where: { group_id: groupId },
        data: { group_id: null },
      });
    }
  }

  const emailIds = txns
    .map((tx) => tx.email_message_id)
    .filter((emailId): emailId is string => Boolean(emailId));

  if (emailIds.length > 0) {
    await prisma.skippedEmail.deleteMany({
      where: { email_message_id: { in: emailIds } },
    });
    await markEmailsRead(emailIds);
  }

  return count;
}

export async function softDeleteTransaction(
  id: string,
  options?: { matchFingerprint?: boolean }
): Promise<number> {
  const count = await softDeleteTransactions([id], options);
  if (count === 0) throw notFound("Transaction");
  return count;
}

/** Best-effort Gmail cleanup, matching the UI delete path. */
async function markEmailsRead(messageIds: string[]) {
  if (messageIds.length === 0) return;
  try {
    const { createGmailClient, hasGmailCredentials, markMessagesRead } =
      await import("@/lib/gmail");
    if (!hasGmailCredentials()) return;
    await markMessagesRead(createGmailClient(), messageIds);
  } catch (error) {
    console.error("Failed to mark deleted emails as read:", error);
  }
}

export async function approveTransaction(id: string) {
  const { count } = await prisma.transaction.updateMany({
    where: { id },
    data: { needs_review: false },
  });
  if (count === 0) throw notFound("Transaction");
  return loadTransactionDTO(id);
}

export async function bulkCategorizeTransactions(
  input: BulkCategorizeInput
): Promise<number> {
  const ids = Array.from(new Set(input.ids.filter(Boolean)));
  const category = input.category.trim();
  const { categoryId, subcategoryId } = await resolveCategoryIds(
    category,
    input.subcategory ?? null
  );

  const { count } = await prisma.transaction.updateMany({
    where: { id: { in: ids } },
    data: { category, categoryId, subcategoryId },
  });

  if (count === 0) throw notFound("Transactions");
  return count;
}

export async function setBudget(input: {
  month: number;
  year: number;
  amount: number;
}) {
  const startMonth = toInternalMonth(input.month);
  const row = await prisma.budget.upsert({
    where: {
      start_month_start_year: {
        start_month: startMonth,
        start_year: input.year,
      },
    },
    update: { amount: input.amount },
    create: {
      start_month: startMonth,
      start_year: input.year,
      amount: input.amount,
    },
  });
  return toBudgetDTO(row);
}

export async function addRepayment(
  transactionId: string,
  input: { amount: number; date: string; note?: string | null }
) {
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
  });
  if (!tx) throw notFound("Transaction");
  if (tx.recoverable_amount == null) {
    throw conflict(
      "not_recoverable",
      "Transaction is not marked as recoverable"
    );
  }

  const repayment = await prisma.repayment.create({
    data: {
      transaction_id: transactionId,
      amount: input.amount,
      date: new Date(input.date),
      note: input.note?.trim() || null,
    },
  });
  await recomputeRecoveryStatus(transactionId);
  return {
    id: repayment.id,
    transaction_id: repayment.transaction_id,
    amount: repayment.amount,
    date: repayment.date.toISOString(),
    note: repayment.note,
  };
}

export async function updateRepayment(
  repaymentId: string,
  input: { amount?: number; date?: string; note?: string | null }
) {
  const repayment = await prisma.repayment.findUnique({
    where: { id: repaymentId },
  });
  if (!repayment) throw notFound("Repayment");

  const data: Prisma.RepaymentUpdateInput = {};
  if (input.amount !== undefined) data.amount = input.amount;
  if (input.date !== undefined) data.date = new Date(input.date);
  if (input.note !== undefined) data.note = input.note?.trim() || null;

  const updated = await prisma.repayment.update({
    where: { id: repaymentId },
    data,
  });
  await recomputeRecoveryStatus(repayment.transaction_id);
  return {
    id: updated.id,
    transaction_id: updated.transaction_id,
    amount: updated.amount,
    date: updated.date.toISOString(),
    note: updated.note,
  };
}

export async function deleteRepayment(repaymentId: string) {
  const repayment = await prisma.repayment.findUnique({
    where: { id: repaymentId },
  });
  if (!repayment) throw notFound("Repayment");
  await prisma.repayment.delete({ where: { id: repaymentId } });
  await recomputeRecoveryStatus(repayment.transaction_id);
  return { deleted: repaymentId, transaction_id: repayment.transaction_id };
}

export async function markRecoverable(
  transactionId: string,
  input: { counterparty: string; recoverable_amount?: number }
) {
  const counterparty = input.counterparty.trim();
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
  });
  if (!tx) throw notFound("Transaction");

  const recoverable =
    input.recoverable_amount !== undefined
      ? input.recoverable_amount
      : tx.amount;
  if (recoverable > tx.amount) {
    throw conflict(
      "recoverable_exceeds_amount",
      "Recoverable amount cannot exceed transaction amount"
    );
  }

  await prisma.transaction.update({
    where: { id: transactionId },
    data: {
      counterparty,
      recoverable_amount: recoverable,
      recovery_status: RECOVERY_STATUS.PENDING,
    },
  });
  await recomputeRecoveryStatus(transactionId);
  return loadTransactionDTO(transactionId);
}

export async function unmarkRecoverable(transactionId: string) {
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
  });
  if (!tx) throw notFound("Transaction");

  await prisma.repayment.deleteMany({
    where: { transaction_id: transactionId },
  });
  await prisma.transaction.update({
    where: { id: transactionId },
    data: {
      counterparty: null,
      recoverable_amount: null,
      recovery_status: null,
    },
  });
  return loadTransactionDTO(transactionId);
}

export async function writeOffRecoverable(transactionId: string) {
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
  });
  if (!tx) throw notFound("Transaction");
  if (tx.recoverable_amount == null) {
    throw conflict(
      "not_recoverable",
      "Transaction is not marked as recoverable"
    );
  }

  await prisma.transaction.update({
    where: { id: transactionId },
    data: { recovery_status: RECOVERY_STATUS.WRITTEN_OFF },
  });
  return loadTransactionDTO(transactionId);
}

export async function reopenRecoverable(transactionId: string) {
  const tx = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: { repayments: true },
  });
  if (!tx) throw notFound("Transaction");
  if (tx.recoverable_amount == null) {
    throw conflict(
      "not_recoverable",
      "Transaction is not marked as recoverable"
    );
  }

  const repaid = sumRepayments(tx.repayments);
  const next = computeRecoveryStatus(tx.recoverable_amount, repaid, null);
  await prisma.transaction.update({
    where: { id: transactionId },
    data: { recovery_status: next },
  });
  return loadTransactionDTO(transactionId);
}

// Re-export the Period type so HTTP/MCP adapters do not need a second import.
export type { Period };
