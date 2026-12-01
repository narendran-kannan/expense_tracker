/**
 * Zod schemas for every externally supplied agent input.
 *
 * These are used by both REST route handlers and MCP tool registration, so a
 * malformed request fails validation before it can reach Prisma. The same
 * coercion works for URL query strings and JSON tool arguments.
 */
import { z } from "zod";
import { periodBounds, type Period } from "@/lib/insights-period";
import { badRequest } from "./errors";

const booleanish = z.preprocess((value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value === "true" || value === "1") return true;
    if (value === "false" || value === "0") return false;
  }
  return value;
}, z.boolean());

const dateString = z
  .string()
  .min(4)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date");

const periodString = z
  .string()
  .regex(/^\d{4}(-\d{2})?$/, "Use YYYY or YYYY-MM")
  .refine((value) => {
    if (value.length === 4) return true;
    const month = Number(value.slice(5, 7));
    return month >= 1 && month <= 12;
  }, "Month must be between 01 and 12");

const monthNumber = z.coerce.number().int().min(1).max(12);
const yearNumber = z.coerce.number().int().min(1970).max(2200);

export const periodInputSchema = z.object({
  period: periodString.optional(),
  month: monthNumber.optional(),
  year: yearNumber.optional(),
});

export type PeriodInput = z.infer<typeof periodInputSchema>;

/**
 * Spend classification used by the dashboard/analytics:
 * - counted: normal spend
 * - tracked: excluded-from-spend categories (savings, investments)
 * - cc_payment: credit-card bill settlements
 * - all: no classification filter
 */
export const spendClassSchema = z.enum([
  "all",
  "counted",
  "tracked",
  "cc_payment",
]);

export const listTransactionsInputSchema = periodInputSchema.extend({
  from: dateString.optional(),
  to: dateString.optional(),
  category: z.string().trim().min(1).optional(),
  merchant: z.string().trim().min(1).optional(),
  is_cc_payment: booleanish.optional(),
  needs_review: booleanish.optional(),
  spend_class: spendClassSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListTransactionsInput = z.infer<typeof listTransactionsInputSchema>;

export const insightsInputSchema = periodInputSchema.extend({
  force: booleanish.default(false),
});

export type InsightsInput = z.infer<typeof insightsInputSchema>;

export const budgetStatusInputSchema = z.object({
  month: monthNumber.optional(),
  year: yearNumber.optional(),
});

export const setBudgetInputSchema = z.object({
  month: monthNumber,
  year: yearNumber,
  amount: z.coerce.number().positive().max(1_000_000_000),
});

export const ignoredListInputSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createTransactionInputSchema = z.object({
  amount: z.coerce.number().positive().max(1_000_000_000),
  merchant: z.string().trim().min(1).max(200),
  date: dateString,
  category: z.string().trim().min(1).max(100),
  subcategory: z.string().trim().min(1).max(100).nullable().optional(),
  is_cc_payment: booleanish.default(false),
  remarks: z.string().max(2000).nullable().optional(),
});

export type CreateTransactionInput = z.infer<
  typeof createTransactionInputSchema
>;

export const updateTransactionFieldsSchema = z.object({
  amount: z.coerce.number().positive().max(1_000_000_000).optional(),
  merchant: z.string().trim().min(1).max(200).optional(),
  date: dateString.optional(),
  category: z.string().trim().min(1).max(100).optional(),
  subcategory: z.string().trim().min(1).max(100).nullable().optional(),
  is_cc_payment: booleanish.optional(),
  remarks: z.string().max(2000).nullable().optional(),
});

export const updateTransactionInputSchema = updateTransactionFieldsSchema.refine(
  (value) => Object.keys(value).length > 0,
  { message: "Provide at least one field to update" }
);

export type UpdateTransactionInput = z.infer<
  typeof updateTransactionInputSchema
>;

export const transactionIdSchema = z.object({
  id: z.string().min(1),
});

export const softDeleteInputSchema = z.object({
  id: z.string().min(1),
  match_fingerprint: booleanish.default(false),
});

export const bulkCategorizeInputSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(500),
  category: z.string().trim().min(1).max(100),
  subcategory: z.string().trim().min(1).max(100).nullable().optional(),
});

export type BulkCategorizeInput = z.infer<typeof bulkCategorizeInputSchema>;

export const repaymentInputSchema = z.object({
  transaction_id: z.string().min(1).optional(),
  amount: z.coerce.number().positive().max(1_000_000_000),
  date: dateString,
  note: z.string().max(2000).nullable().optional(),
});

export const updateRepaymentFieldsSchema = z.object({
  amount: z.coerce.number().positive().max(1_000_000_000).optional(),
  date: dateString.optional(),
  note: z.string().max(2000).nullable().optional(),
});

export const updateRepaymentInputSchema = updateRepaymentFieldsSchema.refine(
  (value) => Object.keys(value).length > 0,
  { message: "Provide at least one field to update" }
);

export const recoverableInputSchema = z.object({
  counterparty: z.string().trim().min(1).max(200),
  recoverable_amount: z.coerce.number().positive().max(1_000_000_000).optional(),
});

export const repaymentIdSchema = z.object({
  id: z.string().min(1),
});

// ---------------------------------------------------------------------------
// Resolution helpers
// ---------------------------------------------------------------------------

export function resolvePeriod(
  input: PeriodInput,
  now: Date = new Date()
): Period {
  if (input.period) {
    if (input.period.length === 4) {
      return { type: "year", year: Number(input.period) };
    }
    return {
      type: "month",
      year: Number(input.period.slice(0, 4)),
      month: Number(input.period.slice(5, 7)) - 1,
    };
  }

  if (input.month !== undefined || input.year !== undefined) {
    return {
      type: "month",
      year: input.year ?? now.getFullYear(),
      month: (input.month ?? now.getMonth() + 1) - 1,
    };
  }

  return { type: "month", year: now.getFullYear(), month: now.getMonth() };
}

function parseBoundary(value: string, edge: "start" | "end"): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    return edge === "start"
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day, 23, 59, 59, 999);
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw badRequest("invalid_date", `Invalid ${edge} date: ${value}`);
  }
  return parsed;
}

export interface ResolvedRange {
  from: Date;
  to: Date;
}

/**
 * Resolve the range for `transactions.list`: an explicit from/to pair wins,
 * otherwise the period is used.
 */
export function resolveRange(
  input: ListTransactionsInput,
  now: Date = new Date()
): ResolvedRange {
  if (input.from || input.to) {
    if (!input.from || !input.to) {
      throw badRequest(
        "invalid_range",
        "Both `from` and `to` are required when using a date range"
      );
    }
    const from = parseBoundary(input.from, "start");
    const to = parseBoundary(input.to, "end");
    if (from > to) {
      throw badRequest("invalid_range", "`from` must be before `to`");
    }
    return { from, to };
  }

  const period = resolvePeriod(input, now);
  const bounds = periodBounds(period);
  return { from: bounds.start, to: bounds.end };
}

/** Convert a 1-12 API month into the app's 0-11 internal month. */
export function toInternalMonth(month: number): number {
  return month - 1;
}
