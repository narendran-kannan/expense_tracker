/**
 * Monthly auto-fix: clean up the current month's expenses.
 *
 * Two layers, in order:
 *   1. Deterministic `CategoryRule`s learned from the user's manual corrections
 *      (exact merchant match). No model involved.
 *   2. The model pass for the remainder: re-categorize clearly-wrong rows and
 *      flag name-variant duplicates ("Airtel" vs "Airtel Pvt Ltd") for delete.
 *
 * Every mutation routes through guards so the blast radius is bounded:
 *   - Only non-EMI, non-recoverable rows are ever offered.
 *   - A delete is only allowed when a *different* row has the same amount on the
 *     same day (a "survivor"), so a lone legitimate expense is never deleted.
 *   - Deletes are soft (IgnoredTransaction tombstone + snapshot → restorable).
 *   - Every applied change is written to the AuditLog.
 */
import { createHash } from "node:crypto";
import { generateObject } from "ai";
import { prisma } from "@/lib/prisma";
import { fixesModel } from "@/lib/ai";
import { AI_MODELS } from "@/lib/ai-config";
import { fixOperationsSchema, type FixOperations } from "@/lib/schemas";
import { buildCategoryPromptText } from "@/lib/categories";
import { toIgnoredSnapshot } from "@/lib/ignore";
import { recordAudit, redactedTransaction } from "@/lib/audit";
import {
  bumpCategoryRuleHits,
  findCategoryRule,
  learnCategoryRule,
  normalizeMerchantKey,
} from "@/lib/fix-rules";
import type { Prisma } from "@/generated/prisma/client";

export const FIX_ACTOR = "monthly-fix";
export const FIX_ACTOR_TYPE = "system" as const;

/** Below this confidence, auto mode leaves the change for review instead. */
const AUTO_CONFIDENCE = (() => {
  const raw = Number(process.env.FIX_AUTO_CONFIDENCE);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.9;
})();

/**
 * How long a rejected proposal stays suppressed. Without this the weekly run
 * would re-propose (and in auto mode re-apply) the exact fix the user already
 * declined — the "ping pong" problem. Scoped to one transaction + op, and long
 * enough to cover the month being fixed.
 */
const REJECT_SUPPRESS_DAYS = (() => {
  const raw = Number(process.env.FIX_REJECT_SUPPRESS_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : 90;
})();

type FullTx = Prisma.TransactionGetPayload<{
  include: {
    subcategoryRef: { select: { name: true } };
    repayments: true;
  };
}>;

export interface MonthFixProposalDTO {
  id: string;
  run_id: string | null;
  transaction_id: string;
  op: string;
  before: Record<string, unknown>;
  after: Record<string, unknown> | null;
  reason: string | null;
  confidence: number | null;
  status: string;
}

export interface MonthFixRunDTO {
  id: string;
  status: string;
  apply_mode: string;
  month: number;
  year: number;
  model: string;
  prompt_hash: string | null;
  tx_count: number;
  rule_hits: number;
  model_ops: number;
  applied: number;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface RunMonthlyFixResult {
  run: MonthFixRunDTO;
  proposals: MonthFixProposalDTO[];
}

export async function getFixConfig(): Promise<{
  apply_mode: string;
  prompt: string | null;
}> {
  const row = await prisma.fixConfig.upsert({
    where: { id: "singleton" },
    update: {},
    create: { id: "singleton", apply_mode: "review" },
  });
  return { apply_mode: row.apply_mode, prompt: row.prompt };
}

export async function setFixApplyMode(mode: "review" | "auto"): Promise<void> {
  await prisma.fixConfig.upsert({
    where: { id: "singleton" },
    update: { apply_mode: mode },
    create: { id: "singleton", apply_mode: mode },
  });
}

export async function setFixPrompt(prompt: string | null): Promise<void> {
  const trimmed = prompt?.trim() ? prompt.trim() : null;
  await prisma.fixConfig.upsert({
    where: { id: "singleton" },
    update: { prompt: trimmed },
    create: { id: "singleton", apply_mode: "review", prompt: trimmed },
  });
}

function currentMonth(now: Date = new Date()): { month: number; year: number } {
  return { month: now.getMonth(), year: now.getFullYear() };
}

function monthLabel(month: number, year: number): string {
  return new Date(year, month, 1).toLocaleString("en-IN", {
    month: "long",
    year: "numeric",
  });
}

async function loadMonthTransactions(
  month: number,
  year: number
): Promise<FullTx[]> {
  const start = new Date(year, month, 1);
  const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
  return prisma.transaction.findMany({
    where: {
      date: { gte: start, lte: end },
      is_emi: false,
      recoverable_amount: null,
    },
    orderBy: [{ date: "asc" }, { merchant: "asc" }],
    include: {
      subcategoryRef: { select: { name: true } },
      repayments: true,
    },
  });
}

async function loadOneTransaction(id: string): Promise<FullTx | null> {
  return prisma.transaction.findUnique({
    where: { id },
    include: {
      subcategoryRef: { select: { name: true } },
      repayments: true,
    },
  });
}

/**
 * `transactionId:op` pairs the user rejected within the suppression window.
 * Persisted proposals are the source of truth — rejecting is a decision, so a
 * later run must not re-propose it.
 */
async function loadSuppressedOps(txIds: string[]): Promise<Set<string>> {
  if (txIds.length === 0) return new Set();
  const cutoff = new Date(Date.now() - REJECT_SUPPRESS_DAYS * 86_400_000);
  const rows = await prisma.fixProposal.findMany({
    where: {
      status: "rejected",
      transaction_id: { in: txIds },
      decided_at: { gte: cutoff },
    },
    select: { transaction_id: true, op: true },
  });
  return new Set(rows.map((row) => `${row.transaction_id}:${row.op}`));
}

async function resolveCategoryIds(
  categoryName: string | undefined,
  subcategoryName: string | null | undefined
): Promise<{ categoryId: string | null; subcategoryId: string | null }> {
  if (!categoryName) return { categoryId: null, subcategoryId: null };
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

/** A delete is only permitted when a *different* row survives (same amount+day). */
async function hasSameAmountDaySibling(
  amount: number,
  date: Date,
  excludeId: string
): Promise<boolean> {
  const dayStart = new Date(date);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(date);
  dayEnd.setHours(23, 59, 59, 999);

  const sibling = await prisma.transaction.findFirst({
    where: {
      amount,
      date: { gte: dayStart, lte: dayEnd },
      id: { not: excludeId },
    },
    select: { id: true },
  });
  return sibling !== null;
}

type FixOp =
  | {
      kind: "recategorize";
      txId: string;
      category?: string;
      subcategory?: string | null;
      isCcPayment?: boolean;
      reason: string;
      confidence: number;
    }
  | { kind: "delete"; txId: string; reason: string; confidence: number };

async function buildCategoryPromptTextLive(): Promise<string> {
  const rows = await prisma.category.findMany({
    where: { parentId: null },
    orderBy: { name: "asc" },
    include: { children: { orderBy: { name: "asc" } } },
  });
  return buildCategoryPromptText(
    rows.map((row) => ({
      name: row.name,
      subcategories: row.children.map((child) => child.name),
    }))
  );
}

function buildFixPrompt(args: {
  categoryPromptText: string;
  txList: unknown[];
  monthLabel: string;
  configPrompt: string | null;
}): string {
  return `You are a careful expense-cleanup assistant for a single person's personal finance tracker (all amounts INR).

You are given the list of THIS month's transactions and the valid categories. Propose a small number of high-confidence corrections so that every expense is correctly categorized and no redundant duplicate remains.

Rules:
- Only use category and subcategory values from the list provided. Do not invent new ones.
- Re-categorize a row ONLY when its current category is clearly wrong given the merchant. Examples of good fixes: a landlord/rent payment under "Transfer" should become "Bills & Utilities" → "Rent"; a SIP/mutual-fund debit should be "Savings & Investments". A family or friend transfer that is really a transfer should stay in "Transfer".
- Duplicates: banks sometimes send two nearly-identical alert emails for one autopaid bill, with slightly different merchant names (e.g. "Airtel" vs "Airtel Pvt Ltd", or "BBPS airtel" vs "AIRTEL"). If two rows are clearly the SAME charge (same amount, same day, related merchant names), propose deleting ONE of them and keep the other. Never delete the only row for a charge — there must always be a surviving row with the same amount on the same day.
- Do not invent transactions, amounts, or dates. Only reference the provided ids.
- Be conservative: when in doubt, do not propose a change. Set confidence 0.9+ only for near-certain fixes; use lower confidence for anything you are unsure about.

${args.configPrompt ? `Additional instructions from the user:\n${args.configPrompt}\n` : ""}
Month: ${args.monthLabel}
Categories:
${args.categoryPromptText}

Transactions (JSON array of { id, amount, merchant, date, category, subcategory }):
${JSON.stringify(args.txList, null, 2)}`;
}

function txListForPrompt(txs: FullTx[]): unknown[] {
  return txs.map((tx) => ({
    id: tx.id,
    amount: tx.amount,
    merchant: tx.merchant,
    date: tx.date.toISOString().slice(0, 10),
    category: tx.category,
    subcategory: tx.subcategoryRef?.name ?? null,
  }));
}

function redactedBefore(tx: FullTx): Record<string, unknown> {
  return redactedTransaction({
    merchant: tx.merchant,
    amount: tx.amount,
    date: tx.date,
    category: tx.category,
    subcategory: tx.subcategoryRef?.name ?? null,
    is_cc_payment: tx.is_cc_payment,
  }) as unknown as Record<string, unknown>;
}

async function softDeleteForFix(tx: FullTx): Promise<void> {
  await prisma.ignoredTransaction.create({
    data: {
      email_message_id: tx.email_message_id,
      amount: tx.amount,
      merchant: tx.merchant,
      date: tx.date,
      category: tx.category,
      is_cc_payment: tx.is_cc_payment,
      match_fingerprint: false,
      reason: "Deleted by monthly auto-fix",
      source: tx.source,
      original_transaction_id: tx.id,
      snapshot: toIgnoredSnapshot(tx) as unknown as Prisma.InputJsonValue,
    },
  });
  await prisma.transaction.delete({ where: { id: tx.id } });
}

/** Apply one recategorize op and return the redacted after-shape. */
async function applyRecategorize(
  tx: FullTx,
  op: Extract<FixOp, { kind: "recategorize" }>,
  runId: string | null
): Promise<Record<string, unknown>> {
  const category = op.category ?? tx.category;
  const subcategory = op.subcategory ?? tx.subcategoryRef?.name ?? null;
  const isCcPayment = op.isCcPayment ?? tx.is_cc_payment;

  const { categoryId, subcategoryId } = await resolveCategoryIds(
    category,
    subcategory
  );

  await prisma.transaction.update({
    where: { id: tx.id },
    data: {
      category,
      categoryId,
      subcategoryId,
      is_cc_payment: isCcPayment,
      // A fix that lands below the review threshold stays flagged manually.
      needs_review: false,
    },
  });

  const after = redactedTransaction({
    merchant: tx.merchant,
    amount: tx.amount,
    date: tx.date,
    category,
    subcategory,
    is_cc_payment: isCcPayment,
  }) as unknown as Record<string, unknown>;

  await recordAudit({
    runId,
    actorType: FIX_ACTOR_TYPE,
    actor: FIX_ACTOR,
    action: "recategorize",
    targetType: "transaction",
    targetId: tx.id,
    before: redactedBefore(tx),
    after,
  });

  return after;
}

async function persistProposal(args: {
  runId: string;
  tx: FullTx;
  op: FixOp;
  after: Record<string, unknown> | null;
  status: string;
}): Promise<MonthFixProposalDTO> {
  const proposal = await prisma.fixProposal.create({
    data: {
      run_id: args.runId,
      transaction_id: args.tx.id,
      op: args.op.kind,
      before: redactedBefore(args.tx) as unknown as Prisma.InputJsonValue,
      after: args.after as unknown as Prisma.InputJsonValue | undefined,
      reason: args.op.reason,
      confidence: args.op.confidence,
      status: args.status,
      decided_at: args.status === "pending" ? null : new Date(),
    },
  });

  return {
    id: proposal.id,
    run_id: proposal.run_id,
    transaction_id: proposal.transaction_id,
    op: proposal.op,
    before: (proposal.before ?? {}) as Record<string, unknown>,
    after: (proposal.after ?? null) as Record<string, unknown> | null,
    reason: proposal.reason,
    confidence: proposal.confidence,
    status: proposal.status,
  };
}

function transientProposal(args: {
  index: number;
  tx: FullTx;
  op: FixOp;
  after: Record<string, unknown> | null;
  status: string;
}): MonthFixProposalDTO {
  return {
    id: `dry-${args.index}`,
    run_id: null,
    transaction_id: args.tx.id,
    op: args.op.kind,
    before: redactedBefore(args.tx),
    after: args.after,
    reason: args.op.reason,
    confidence: args.op.confidence,
    status: args.status,
  };
}

export async function runMonthlyFix(opts: {
  dryRun?: boolean;
}): Promise<RunMonthlyFixResult> {
  const dryRun = opts.dryRun !== false;
  const { month, year } = currentMonth();
  const config = await getFixConfig();

  const txs = await loadMonthTransactions(month, year);
  const byId = new Map(txs.map((tx) => [tx.id, tx]));
  const suppressed = await loadSuppressedOps(txs.map((tx) => tx.id));

  const run = await prisma.monthlyFixRun.create({
    data: {
      status: txs.length === 0 ? "completed" : "running",
      apply_mode: config.apply_mode,
      month,
      year,
      model: AI_MODELS.fixes,
      tx_count: txs.length,
      started_at: new Date(),
      finished_at: txs.length === 0 ? new Date() : null,
    },
  });

  const proposals: MonthFixProposalDTO[] = [];

  if (txs.length === 0) {
    return {
      run: toRunDTO(run),
      proposals,
    };
  }

  try {
    // 1. Deterministic rules (exact merchant match).
    const ruleOps: FixOp[] = [];
    for (const tx of txs) {
      const rule = await findCategoryRule(tx.merchant);
      if (!rule) continue;
      const currentSub = tx.subcategoryRef?.name ?? null;
      const changed =
        rule.category !== tx.category ||
        (rule.subcategory ?? null) !== currentSub ||
        rule.is_cc_payment !== tx.is_cc_payment;
      if (!changed) continue;
      ruleOps.push({
        kind: "recategorize",
        txId: tx.id,
        category: rule.category,
        subcategory: rule.subcategory,
        isCcPayment: rule.is_cc_payment,
        reason: "Learned rule for this merchant",
        confidence: 1,
      });
    }

    // 2. Model pass over the remainder.
    const ruleHandledIds = new Set(ruleOps.map((op) => op.txId));
    const remainingTxs = txs.filter((tx) => !ruleHandledIds.has(tx.id));

    let modelOps: FixOp[] = [];
    if (remainingTxs.length > 0) {
      const categoryPromptText = await buildCategoryPromptTextLive();
      const prompt = buildFixPrompt({
        categoryPromptText,
        txList: txListForPrompt(remainingTxs),
        monthLabel: monthLabel(month, year),
        configPrompt: config.prompt,
      });
      const promptHash = createHash("sha256").update(prompt).digest("hex");

      const { object } = await generateObject({
        model: fixesModel(),
        schema: fixOperationsSchema,
        prompt,
      });

      await prisma.monthlyFixRun.update({
        where: { id: run.id },
        data: { prompt_hash: promptHash },
      });

      modelOps = normalizeModelOps(object, byId, ruleHandledIds);
    }

    const ops = [...ruleOps, ...modelOps];
    let applied = 0;
    let index = 0;

    for (const op of ops) {
      const tx = byId.get(op.txId);
      if (!tx) continue;
      index += 1;

      // Respect a prior rejection: never re-propose the same transaction+op.
      if (suppressed.has(`${op.txId}:${op.kind}`)) {
        const suppressedOp: FixOp = {
          ...op,
          reason: `${op.reason} [previously rejected — not re-proposed]`,
        };
        proposals.push(
          await persistSkipped(dryRun, run.id, index, tx, suppressedOp)
        );
        continue;
      }

      if (op.kind === "delete") {
        const sibling = await hasSameAmountDaySibling(
          tx.amount,
          tx.date,
          tx.id
        );
        if (!sibling) {
          const blocked: FixOp = {
            ...op,
            reason: `${op.reason} [blocked: no same-amount/day survivor]`,
          };
          proposals.push(await persistSkipped(dryRun, run.id, index, tx, blocked));
          continue;
        }
      }

      const shouldApplyNow =
        !dryRun &&
        config.apply_mode === "auto" &&
        op.confidence >= AUTO_CONFIDENCE;

      if (dryRun) {
        const after =
          op.kind === "recategorize"
            ? await applyRecategorizeDry(tx, op)
            : null;
        proposals.push(
          transientProposal({ index, tx, op, after, status: "pending" })
        );
      } else if (shouldApplyNow) {
        const after =
          op.kind === "recategorize"
            ? await applyRecategorize(tx, op, run.id)
            : await applyDeleteAndLog(tx, op, run.id);
        applied += 1;
        proposals.push(
          transientProposal({ index, tx, op, after, status: "applied" })
        );
      } else if (config.apply_mode === "review") {
        const after =
          op.kind === "recategorize"
            ? await applyRecategorizeDry(tx, op)
            : null;
        proposals.push(
          await persistProposal({
            runId: run.id,
            tx,
            op,
            after,
            status: "pending",
          })
        );
      } else {
        // Auto mode but below confidence: keep for review rather than guessing.
        const after =
          op.kind === "recategorize"
            ? await applyRecategorizeDry(tx, op)
            : null;
        proposals.push(
          await persistProposal({
            runId: run.id,
            tx,
            op,
            after,
            status: "pending",
          })
        );
      }
    }

    const updated = await prisma.monthlyFixRun.update({
      where: { id: run.id },
      data: {
        status: "completed",
        finished_at: new Date(),
        rule_hits: ruleOps.length,
        model_ops: modelOps.length,
        applied,
      },
    });

    return { run: toRunDTO(updated), proposals };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    const failed = await prisma.monthlyFixRun.update({
      where: { id: run.id },
      data: { status: "failed", error: message, finished_at: new Date() },
    });
    return { run: toRunDTO(failed), proposals };
  }
}

/** Compute the redacted target without writing (for review/dry-run display). */
async function applyRecategorizeDry(
  tx: FullTx,
  op: Extract<FixOp, { kind: "recategorize" }>
): Promise<Record<string, unknown>> {
  const category = op.category ?? tx.category;
  const subcategory = op.subcategory ?? tx.subcategoryRef?.name ?? null;
  const isCcPayment = op.isCcPayment ?? tx.is_cc_payment;
  return redactedTransaction({
    merchant: tx.merchant,
    amount: tx.amount,
    date: tx.date,
    category,
    subcategory,
    is_cc_payment: isCcPayment,
  }) as unknown as Record<string, unknown>;
}

async function applyDeleteAndLog(
  tx: FullTx,
  op: FixOp,
  runId: string | null
): Promise<null> {
  await softDeleteForFix(tx);
  await recordAudit({
    runId,
    actorType: FIX_ACTOR_TYPE,
    actor: FIX_ACTOR,
    action: "soft_delete",
    targetType: "transaction",
    targetId: tx.id,
    before: redactedBefore(tx),
    after: null,
  });
  return null;
}

async function persistSkipped(
  dryRun: boolean,
  runId: string,
  index: number,
  tx: FullTx,
  op: FixOp
): Promise<MonthFixProposalDTO> {
  if (dryRun) {
    return transientProposal({ index, tx, op, after: null, status: "skipped" });
  }
  return persistProposal({
    runId,
    tx,
    op,
    after: null,
    status: "skipped",
  });
}

/**
 * Does this recategorize op actually change anything? Models sometimes "fix"
 * a row that is already correct (e.g. re-asserting is_cc_payment on a card
 * bill), which in auto mode would count as applied and write a misleading
 * audit entry.
 */
export function modelOpChanges(
  tx: FullTx,
  op: {
    category?: string;
    subcategory?: string | null;
    is_cc_payment?: boolean;
  }
): boolean {
  const currentSub = tx.subcategoryRef?.name ?? null;
  const nextCategory = op.category ?? tx.category;
  const nextSub = op.subcategory ?? currentSub;
  const nextCc = op.is_cc_payment ?? tx.is_cc_payment;
  return (
    nextCategory !== tx.category ||
    nextSub !== currentSub ||
    nextCc !== tx.is_cc_payment
  );
}

/** Validate model output: unknown/stale ids dropped; no double-handling. */
function normalizeModelOps(
  object: FixOperations,
  byId: Map<string, FullTx>,
  ruleHandledIds: Set<string>
): FixOp[] {
  const ops: FixOp[] = [];
  const seen = new Set<string>();

  for (const op of object.recategorize ?? []) {
    const tx = byId.get(op.id);
    if (!tx) continue;
    if (ruleHandledIds.has(op.id) || seen.has(op.id)) continue;
    if (
      op.category === undefined &&
      op.subcategory === undefined &&
      op.is_cc_payment === undefined
    ) {
      continue;
    }
    if (!modelOpChanges(tx, op)) continue;
    seen.add(op.id);
    ops.push({
      kind: "recategorize",
      txId: op.id,
      category: op.category,
      subcategory: op.subcategory,
      isCcPayment: op.is_cc_payment,
      reason: op.reason,
      confidence: op.confidence,
    });
  }

  for (const del of object.delete_ids ?? []) {
    if (!byId.has(del.id)) continue;
    if (seen.has(del.id)) continue;
    seen.add(del.id);
    ops.push({
      kind: "delete",
      txId: del.id,
      reason: del.reason,
      confidence: del.confidence,
    });
  }

  return ops;
}

function toRunDTO(run: {
  id: string;
  status: string;
  apply_mode: string;
  month: number;
  year: number;
  model: string;
  prompt_hash: string | null;
  tx_count: number;
  rule_hits: number;
  model_ops: number;
  applied: number;
  started_at: Date;
  finished_at: Date | null;
  error: string | null;
}): MonthFixRunDTO {
  return {
    id: run.id,
    status: run.status,
    apply_mode: run.apply_mode,
    month: run.month + 1,
    year: run.year,
    model: run.model,
    prompt_hash: run.prompt_hash,
    tx_count: run.tx_count,
    rule_hits: run.rule_hits,
    model_ops: run.model_ops,
    applied: run.applied,
    started_at: run.started_at.toISOString(),
    finished_at: run.finished_at?.toISOString() ?? null,
    error: run.error,
  };
}

// ---------------------------------------------------------------------------
// Proposals (review mode)
// ---------------------------------------------------------------------------

async function proposalToDTO(proposal: {
  id: string;
  run_id: string;
  transaction_id: string;
  op: string;
  before: unknown;
  after: unknown;
  reason: string | null;
  confidence: number | null;
  status: string;
}): Promise<MonthFixProposalDTO> {
  return {
    id: proposal.id,
    run_id: proposal.run_id,
    transaction_id: proposal.transaction_id,
    op: proposal.op,
    before: (proposal.before ?? {}) as Record<string, unknown>,
    after: (proposal.after ?? null) as Record<string, unknown> | null,
    reason: proposal.reason,
    confidence: proposal.confidence,
    status: proposal.status,
  };
}

export async function listPendingProposals(): Promise<MonthFixProposalDTO[]> {
  const rows = await prisma.fixProposal.findMany({
    where: { status: "pending" },
    orderBy: { created_at: "asc" },
  });
  return Promise.all(rows.map(proposalToDTO));
}

export async function applyProposal(
  id: string
): Promise<MonthFixProposalDTO | null> {
  const proposal = await prisma.fixProposal.findUnique({ where: { id } });
  if (!proposal || proposal.status !== "pending") return null;

  const tx = await loadOneTransaction(proposal.transaction_id);
  if (!tx) {
    await prisma.fixProposal.update({
      where: { id },
      data: { status: "skipped", decided_at: new Date() },
    });
    return proposalToDTO({ ...proposal, status: "skipped" });
  }

  if (proposal.op === "delete") {
    const sibling = await hasSameAmountDaySibling(tx.amount, tx.date, tx.id);
    if (!sibling) {
      await prisma.fixProposal.update({
        where: { id },
        data: { status: "skipped", decided_at: new Date() },
      });
      return proposalToDTO({ ...proposal, status: "skipped" });
    }
    await softDeleteForFix(tx);
    await recordAudit({
      runId: proposal.run_id,
      proposalId: proposal.id,
      actorType: FIX_ACTOR_TYPE,
      actor: FIX_ACTOR,
      action: "soft_delete",
      targetType: "transaction",
      targetId: tx.id,
      before: (proposal.before as object) ?? redactedBefore(tx),
    });
  } else {
    const after = (proposal.after ?? {}) as {
      category?: string;
      subcategory?: string | null;
      is_cc_payment?: boolean;
    };
    const category = after.category ?? tx.category;
    const subcategory = after.subcategory ?? tx.subcategoryRef?.name ?? null;
    const isCcPayment = after.is_cc_payment ?? tx.is_cc_payment;

    const { categoryId, subcategoryId } = await resolveCategoryIds(
      category,
      subcategory
    );
    await prisma.transaction.update({
      where: { id: tx.id },
      data: {
        category,
        categoryId,
        subcategoryId,
        is_cc_payment: isCcPayment,
        // The user (or auto mode) has decided this row — mirrors applyRecategorize.
        needs_review: false,
      },
    });
    await recordAudit({
      runId: proposal.run_id,
      proposalId: proposal.id,
      actorType: FIX_ACTOR_TYPE,
      actor: FIX_ACTOR,
      action: "recategorize",
      targetType: "transaction",
      targetId: tx.id,
      before: (proposal.before as object) ?? redactedBefore(tx),
      after: redactedTransaction({
        merchant: tx.merchant,
        amount: tx.amount,
        date: tx.date,
        category,
        subcategory,
        is_cc_payment: isCcPayment,
      }),
    });
  }

  await prisma.fixProposal.update({
    where: { id },
    data: { status: "applied", decided_at: new Date() },
  });
  if (proposal.run_id) {
    await prisma.monthlyFixRun.updateMany({
      where: { id: proposal.run_id },
      data: { applied: { increment: 1 } },
    });
  }

  return proposalToDTO({ ...proposal, status: "applied" });
}

export async function rejectProposal(
  id: string
): Promise<MonthFixProposalDTO | null> {
  const proposal = await prisma.fixProposal.findUnique({ where: { id } });
  if (!proposal || proposal.status !== "pending") return null;
  await prisma.fixProposal.update({
    where: { id },
    data: { status: "rejected", decided_at: new Date() },
  });
  await recordAudit({
    runId: proposal.run_id,
    proposalId: proposal.id,
    actorType: "user",
    actor: "you",
    action: "reject_fix",
    targetType: "proposal",
    targetId: id,
    // Same before/after so the audit UI renders "merchant reject fix" rather
    // than a category arrow.
    before: proposal.before ?? undefined,
    after: proposal.before ?? undefined,
  });
  return proposalToDTO({ ...proposal, status: "rejected" });
}

export async function applyAllProposals(): Promise<{
  applied: number;
  leftover: number;
}> {
  const pending = await prisma.fixProposal.findMany({
    where: { status: "pending" },
    select: { id: true },
  });
  let applied = 0;
  for (const { id } of pending) {
    const result = await applyProposal(id);
    if (result && result.status === "applied") applied += 1;
  }
  return { applied, leftover: pending.length - applied };
}

export async function listFixRuns(): Promise<MonthFixRunDTO[]> {
  const rows = await prisma.monthlyFixRun.findMany({
    orderBy: { started_at: "desc" },
    take: 20,
  });
  return rows.map(toRunDTO);
}

export { learnCategoryRule, bumpCategoryRuleHits, normalizeMerchantKey };
