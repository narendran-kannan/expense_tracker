/**
 * Deterministic merchant → category rules learned from the user's own manual
 * corrections. The monthly auto-fix applies these *before* asking the model, so
 * a known merchant is never re-decided. Exact matches only: name variance
 * ("Airtel" vs "Airtel Pvt Ltd") remains the model's job.
 */
import { prisma } from "@/lib/prisma";

/** Normalize a merchant name for stable matching. */
export function normalizeMerchantKey(merchant: string): string {
  return merchant.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface CategoryRuleLike {
  category: string;
  subcategory: string | null;
  is_cc_payment: boolean;
}

/**
 * Record (or update) a rule after the user manually re-categorizes a
 * transaction. Called from the user-facing action path only — never from the
 * auto-fixer itself, so the model's decisions never become "learned" rules.
 */
export async function learnCategoryRule(
  merchant: string,
  category: string,
  subcategory: string | null,
  isCcPayment?: boolean
): Promise<void> {
  const merchantKey = normalizeMerchantKey(merchant);
  if (!merchantKey) return;

  await prisma.categoryRule.upsert({
    where: { merchant_key: merchantKey },
    update: {
      category,
      subcategory: subcategory ?? null,
      ...(isCcPayment !== undefined ? { is_cc_payment: isCcPayment } : {}),
    },
    create: {
      merchant_key: merchantKey,
      category,
      subcategory: subcategory ?? null,
      is_cc_payment: isCcPayment ?? false,
      source: "user_correction",
    },
  });
}

export async function findCategoryRule(
  merchant: string
): Promise<CategoryRuleLike | null> {
  const merchantKey = normalizeMerchantKey(merchant);
  if (!merchantKey) return null;

  const rule = await prisma.categoryRule.findUnique({
    where: { merchant_key: merchantKey },
  });
  if (!rule) return null;
  return {
    category: rule.category,
    subcategory: rule.subcategory,
    is_cc_payment: rule.is_cc_payment,
  };
}

export async function bumpCategoryRuleHits(merchant: string): Promise<void> {
  const merchantKey = normalizeMerchantKey(merchant);
  if (!merchantKey) return;
  await prisma.categoryRule.updateMany({
    where: { merchant_key: merchantKey },
    data: { hits: { increment: 1 } },
  });
}
