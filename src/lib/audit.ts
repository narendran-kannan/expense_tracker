/**
 * Persisted, append-only audit trail (distinct from `src/lib/agent/audit.ts`,
 * which writes a stderr JSON line for agent surfaces).
 *
 * The monthly auto-fixer records every applied change here so the user can see
 * "who changed what, when" in the /audit page and tune the fix prompt. It is
 * deliberately redacted: `before` / `after` are constructed explicitly and never
 * carry `email_message_id`, raw email text, or snapshot internals.
 */
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";

export type AuditActorType = "user" | "agent" | "system";

export interface AuditInput {
  runId?: string | null;
  proposalId?: string | null;
  actorType: AuditActorType;
  actor: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  before?: unknown;
  after?: unknown;
}

export async function recordAudit(input: AuditInput): Promise<void> {
  await prisma.auditLog.create({
    data: {
      run_id: input.runId ?? null,
      proposal_id: input.proposalId ?? null,
      actor_type: input.actorType,
      actor: input.actor,
      action: input.action,
      target_type: input.targetType,
      target_id: input.targetId ?? null,
      before:
        input.before === undefined
          ? undefined
          : (input.before as Prisma.InputJsonValue),
      after:
        input.after === undefined
          ? undefined
          : (input.after as Prisma.InputJsonValue),
    },
  });
}

export interface RedactableTransaction {
  merchant: string;
  amount: number;
  date: Date;
  category: string;
  subcategory?: string | null;
  is_cc_payment: boolean;
}

export interface RedactedTransactionShape {
  merchant: string;
  amount: number;
  date: string;
  category: string;
  subcategory: string | null;
  is_cc_payment: boolean;
}

/** The only fields that may ever appear in an audit snapshot. */
export function redactedTransaction(
  tx: RedactableTransaction
): RedactedTransactionShape {
  return {
    merchant: tx.merchant,
    amount: tx.amount,
    date: tx.date.toISOString(),
    category: tx.category,
    subcategory: tx.subcategory ?? null,
    is_cc_payment: tx.is_cc_payment,
  };
}

export interface AuditLogDTO {
  id: string;
  run_id: string | null;
  actor_type: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  before: unknown;
  after: unknown;
  created_at: string;
}

export async function listAuditLogs(limit = 200): Promise<AuditLogDTO[]> {
  const rows = await prisma.auditLog.findMany({
    orderBy: { created_at: "desc" },
    take: limit,
  });
  return rows.map((row) => ({
    id: row.id,
    run_id: row.run_id,
    actor_type: row.actor_type,
    actor: row.actor,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    before: row.before,
    after: row.after,
    created_at: row.created_at.toISOString(),
  }));
}
