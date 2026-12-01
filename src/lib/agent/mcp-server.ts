/**
 * The shared MCP toolset.
 *
 * The exact same factory backs the local stdio server and the remote
 * streamable-HTTP endpoint, so the two surfaces cannot drift apart.
 */
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  requireScopes,
  type AuthInfo,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Period } from "@/lib/insights-period";
import { AGENT_SCOPES, isStdioWriteEnabled } from "./config";
import { hashArgs, recordAudit } from "./audit";
import { AgentError, isAgentError } from "./errors";
import { checkInsightsForceCooldown } from "./rate-limit";
import { revalidateAgentWrites } from "./revalidate";
import {
  budgetStatusInputSchema,
  bulkCategorizeInputSchema,
  createTransactionInputSchema,
  ignoredListInputSchema,
  insightsInputSchema,
  listTransactionsInputSchema,
  periodInputSchema,
  recoverableInputSchema,
  repaymentInputSchema,
  setBudgetInputSchema,
  softDeleteInputSchema,
  transactionIdSchema,
  updateRepaymentFieldsSchema,
  updateTransactionFieldsSchema,
} from "./schemas";
import * as service from "./service";

const SERVER_INFO = { name: "expense-tracker", version: "0.26.0" } as const;

function jsonResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown): CallToolResult {
  const message =
    error instanceof Error ? error.message : "Unknown tool error";
  if (error instanceof AgentError) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { error: error.code, message, details: error.details },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

function periodFromResource(type: string, key: string): Period {
  if (type === "month" && /^\d{4}-\d{2}$/.test(key)) {
    const month = Number(key.slice(5, 7));
    if (month >= 1 && month <= 12) {
      return { type: "month", year: Number(key.slice(0, 4)), month: month - 1 };
    }
  }
  if (type === "year" && /^\d{4}$/.test(key)) {
    return { type: "year", year: Number(key) };
  }
  throw new Error("Use type=month with key=YYYY-MM, or type=year with key=YYYY");
}

function readResourceResult(uri: string, data: unknown) {
  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export interface McpFactoryContext {
  authInfo?: AuthInfo;
}

/**
 * Build one MCP server instance. `authInfo` is supplied per HTTP request by
 * the route handler; stdio leaves it undefined and uses env gates instead.
 */
export function buildExpenseMcpServer(
  ctx: McpFactoryContext = {}
): McpServer {
  const authInfo = ctx.authInfo;
  const principal = authInfo?.clientId ?? "local-stdio";
  const writeAllowed = authInfo
    ? authInfo.scopes.includes(AGENT_SCOPES.WRITE)
    : isStdioWriteEnabled();

  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: {}, resources: {} },
    instructions:
      "Read-mostly access to the user's personal expense tracker. " +
      "Amounts are INR. Call categories.list before writing categories. " +
      "Write tools require the expense.write scope.",
  });

  function readTool<T extends z.ZodType>(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema: T;
    },
    handler: (args: z.infer<T>) => Promise<unknown>
  ) {
    server.registerTool(
      name,
      {
        ...config,
        annotations: { readOnlyHint: true },
      },
      (async (args: z.infer<T>) => {
        try {
          return jsonResult(await handler(args));
        } catch (error) {
          return errorResult(error);
        }
      }) as never
    );
  }

  function writeTool<T extends z.ZodType>(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema: T;
      destructive?: boolean;
    },
    handler: (args: z.infer<T>) => Promise<unknown>
  ) {
    const { destructive, ...toolConfig } = config;
    server.registerTool(
      name,
      {
        ...toolConfig,
        annotations: {
          readOnlyHint: false,
          destructiveHint: destructive === true,
        },
        scopeChallenge: requireScopes(AGENT_SCOPES.WRITE),
      },
      (async (args: z.infer<T>) => {
        if (!writeAllowed) {
          return errorResult(
            new AgentError(
              403,
              "insufficient_scope",
              "This token is read-only; request the expense.write scope"
            )
          );
        }
        try {
          const data = await handler(args);
          await revalidateAgentWrites();
          recordAudit({
            principal,
            action: name,
            outcome: "ok",
            argsHash: hashArgs(args),
          });
          return jsonResult(data);
        } catch (error) {
          recordAudit({
            principal,
            action: name,
            outcome: isAgentError(error) && error.status === 403 ? "denied" : "error",
            argsHash: hashArgs(args),
            status: isAgentError(error) ? error.status : undefined,
            detail: error instanceof Error ? error.message : undefined,
          });
          return errorResult(error);
        }
      }) as never
    );
  }

  // -------------------------------------------------------------------------
  // Read tools
  // -------------------------------------------------------------------------

  readTool(
    "transactions.list",
    {
      title: "List transactions",
      description:
        "List transactions for a period or explicit date range, with filters. " +
        "Raw EMI purchases appear once; their monthly projections are in emis.list. " +
        "Email message ids and raw email text are never exposed.",
      inputSchema: listTransactionsInputSchema,
    },
    (args) => service.listTransactions(args)
  );

  readTool(
    "transactions.summary",
    {
      title: "Spending summary",
      description:
        "Pre-computed spend aggregates for a month or year: counted spend, " +
        "tracked-not-counted, CC payments, pending review, category and merchant " +
        "breakdowns, anomalies and recurring candidates. `tracked` contains the " +
        "savings/investment breakdown separately.",
      inputSchema: periodInputSchema,
    },
    (args) => service.getSummary(args)
  );

  readTool(
    "tracked.list",
    {
      title: "List tracked expenses",
      description:
        "Transactions in excluded-from-spend categories (savings, investments, " +
        "etc.) plus virtual EMI installments in those categories. This is the " +
        "same view as the dashboard's /tracked page and is never counted as spend.",
      inputSchema: listTransactionsInputSchema,
    },
    (args) => service.getTracked(args)
  );

  readTool(
    "insights.get",
    {
      title: "Get insights",
      description:
        "Cached insight prose (summary, trends, anomalies, suggestions) plus the " +
        "stats it was generated from. `force=true` regenerates through the app's " +
        "ZDR-enforced model and is rate-limited.",
      inputSchema: insightsInputSchema,
    },
    (args) => {
      if (args.force) {
        const cooldown = checkInsightsForceCooldown(`mcp:${principal}`);
        if (!cooldown.allowed) {
          throw new AgentError(
            429,
            "insights_force_cooldown",
            "Insight regeneration is rate-limited; retry later",
            { retry_after_seconds: cooldown.retryAfterSeconds }
          );
        }
      }
      return service.getInsights(args);
    }
  );

  readTool(
    "budgets.get",
    {
      title: "List budgets",
      description: "All stored budget rows, newest first.",
      inputSchema: z.object({}),
    },
    () => service.listBudgets()
  );

  readTool(
    "budgets.status",
    {
      title: "Budget status",
      description:
        "Budget vs counted spend for a month, including remaining/over amounts and " +
        "any recorded carryover overage.",
      inputSchema: budgetStatusInputSchema,
    },
    (args) => service.getBudgetStatus(args)
  );

  readTool(
    "recoverables.list",
    {
      title: "List recoverables",
      description:
        "Money owed to the user, grouped by counterparty, with outstanding and " +
        "repaid totals.",
      inputSchema: z.object({}),
    },
    () => service.listRecoverables()
  );

  readTool(
    "emis.list",
    {
      title: "List EMIs",
      description:
        "Running EMI purchases with progress and the full month-by-month schedule.",
      inputSchema: z.object({}),
    },
    () => service.listEmis()
  );

  readTool(
    "categories.list",
    {
      title: "List categories",
      description:
        "Live parent/subcategory tree, including excluded_from_spend flags. Use " +
        "these exact names when writing transactions.",
      inputSchema: z.object({}),
    },
    () => service.listCategories()
  );

  readTool(
    "ignored.list",
    {
      title: "List ignored transactions",
      description:
        "Soft-deleted transactions with the days left before their tombstones are purged.",
      inputSchema: ignoredListInputSchema,
    },
    (args) => service.listIgnored(args)
  );

  // -------------------------------------------------------------------------
  // Write tools
  // -------------------------------------------------------------------------

  writeTool(
    "transactions.create",
    {
      title: "Create transaction",
      description:
        "Add a manual transaction. Rejects an exact amount/merchant/date duplicate.",
      inputSchema: createTransactionInputSchema,
    },
    (args) => service.createTransaction(args)
  );

  writeTool(
    "transactions.update",
    {
      title: "Update transaction",
      description:
        "Patch amount, merchant, date, category/subcategory, CC flag or remarks.",
      inputSchema: updateTransactionFieldsSchema
        .extend({ id: z.string().min(1) })
        .refine((value) => Object.keys(value).length > 1, {
          message: "Provide at least one field to update",
        }),
    },
    ({ id, ...args }) => service.updateTransaction(id, args)
  );

  writeTool(
    "transactions.soft_delete",
    {
      title: "Soft-delete transaction",
      description:
        "Move a transaction to Ignored with a tombstone. Never hard-deletes and " +
        "never deletes the source email.",
      inputSchema: softDeleteInputSchema,
      destructive: true,
    },
    ({ id, match_fingerprint }) =>
      service.softDeleteTransaction(id, {
        matchFingerprint: match_fingerprint,
      })
  );

  writeTool(
    "transactions.bulk_categorize",
    {
      title: "Bulk categorize",
      description: "Set the category (and optional subcategory) on up to 500 ids.",
      inputSchema: bulkCategorizeInputSchema,
    },
    (args) => service.bulkCategorizeTransactions(args)
  );

  writeTool(
    "transactions.approve",
    {
      title: "Approve transaction",
      description: "Clear needs_review on a transaction.",
      inputSchema: transactionIdSchema,
    },
    ({ id }) => service.approveTransaction(id)
  );

  writeTool(
    "budgets.set",
    {
      title: "Set budget",
      description: "Upsert the monthly budget for a month/year.",
      inputSchema: setBudgetInputSchema,
    },
    (args) => service.setBudget(args)
  );

  writeTool(
    "repayments.add",
    {
      title: "Add repayment",
      description: "Record a repayment against a recoverable transaction.",
      inputSchema: transactionIdSchema.merge(repaymentInputSchema),
    },
    ({ id, amount, date, note }) =>
      service.addRepayment(id, { amount, date, note })
  );

  writeTool(
    "repayments.update",
    {
      title: "Update repayment",
      description: "Patch a repayment amount, date or note.",
      inputSchema: updateRepaymentFieldsSchema
        .extend({ id: z.string().min(1) })
        .refine((value) => Object.keys(value).length > 1, {
          message: "Provide at least one field to update",
        }),
    },
    ({ id, ...args }) => service.updateRepayment(id, args)
  );

  writeTool(
    "repayments.delete",
    {
      title: "Delete repayment",
      description: "Delete a repayment and recompute the recovery status.",
      inputSchema: z.object({ id: z.string().min(1) }),
      destructive: true,
    },
    ({ id }) => service.deleteRepayment(id)
  );

  writeTool(
    "transactions.mark_recoverable",
    {
      title: "Mark recoverable",
      description:
        "Mark a transaction as money lent to a counterparty, wholly or partially.",
      inputSchema: transactionIdSchema.merge(recoverableInputSchema),
    },
    ({ id, counterparty, recoverable_amount }) =>
      service.markRecoverable(id, { counterparty, recoverable_amount })
  );

  writeTool(
    "transactions.unmark_recoverable",
    {
      title: "Unmark recoverable",
      description:
        "Remove recoverable metadata and all repayments from a transaction.",
      inputSchema: transactionIdSchema,
      destructive: true,
    },
    ({ id }) => service.unmarkRecoverable(id)
  );

  writeTool(
    "transactions.write_off",
    {
      title: "Write off recoverable",
      description: "Mark the outstanding recoverable balance as written off.",
      inputSchema: transactionIdSchema,
    },
    ({ id }) => service.writeOffRecoverable(id)
  );

  writeTool(
    "transactions.reopen_recoverable",
    {
      title: "Reopen recoverable",
      description: "Recompute recovery status from repayments after a write-off.",
      inputSchema: transactionIdSchema,
    },
    ({ id }) => service.reopenRecoverable(id)
  );

  // -------------------------------------------------------------------------
  // Resources
  // -------------------------------------------------------------------------

  server.registerResource(
    "categories",
    "expense://categories",
    {
      title: "Category tree",
      description: "Live parent/subcategory tree with spend-exclusion flags.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 60_000, cacheScope: "private" },
    },
    async (uri) => readResourceResult(uri.href, await service.listCategories())
  );

  server.registerResource(
    "summary",
    new ResourceTemplate("expense://summary/{type}/{key}", { list: undefined }),
    {
      title: "Period summary",
      description:
        "Stats blob for a period. type=month|year, key=YYYY-MM|YYYY.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const type = String(variables.type);
      const key = String(variables.key);
      const period = periodFromResource(type, key);
      const summary = await service.getSummary({
        period: period.type === "year" ? key : key,
      });
      return readResourceResult(uri.href, summary);
    }
  );

  server.registerResource(
    "tracked",
    new ResourceTemplate("expense://tracked/{type}/{key}", { list: undefined }),
    {
      title: "Tracked expenses",
      description:
        "Excluded-from-spend (savings/investments) totals for a period. " +
        "type=month|year, key=YYYY-MM|YYYY.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const type = String(variables.type);
      const key = String(variables.key);
      periodFromResource(type, key);
      const tracked = await service.getTracked({
        period: key,
        limit: 500,
        offset: 0,
      });
      return readResourceResult(uri.href, tracked);
    }
  );

  server.registerResource(
    "insights",
    new ResourceTemplate("expense://insights/{type}/{key}", { list: undefined }),
    {
      title: "Cached insight",
      description:
        "Cached insight prose for a period. Never triggers a model call.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const type = String(variables.type);
      const key = String(variables.key);
      const period = periodFromResource(type, key);
      const cached = await service.getCachedInsight(period);
      if (!cached) {
        throw new ResourceNotFoundError(
          uri.href,
          "No cached insight for this period yet; call insights.get first"
        );
      }
      return readResourceResult(uri.href, cached);
    }
  );

  return server;
}

/**
 * Type-compatible wrapper for `createMcpHandler`/`serveStdio`, which pass a
 * richer context. Only `authInfo` matters here.
 */
export function mcpServerFactory(ctx: {
  authInfo?: AuthInfo;
  era?: string;
  requestInfo?: Request;
}): McpServer {
  return buildExpenseMcpServer({ authInfo: ctx.authInfo });
}
