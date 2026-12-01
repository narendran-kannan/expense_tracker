import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSummary: vi.fn(),
  getTracked: vi.fn(),
  listCategories: vi.fn(),
  createTransaction: vi.fn(),
}));

vi.mock("./service", () => ({
  listTransactions: vi.fn(),
  getSummary: mocks.getSummary,
  getTracked: mocks.getTracked,
  getInsights: vi.fn(),
  listBudgets: vi.fn().mockResolvedValue([]),
  getBudgetStatus: vi.fn(),
  listRecoverables: vi.fn().mockResolvedValue([]),
  listEmis: vi.fn().mockResolvedValue([]),
  listCategories: mocks.listCategories,
  listIgnored: vi.fn().mockResolvedValue({
    pagination: { total: 0, limit: 100, offset: 0, has_more: false },
    ignored: [],
  }),
  getCachedInsight: vi.fn().mockResolvedValue(null),
  createTransaction: mocks.createTransaction,
  updateTransaction: vi.fn(),
  softDeleteTransaction: vi.fn(),
  bulkCategorizeTransactions: vi.fn(),
  approveTransaction: vi.fn(),
  setBudget: vi.fn(),
  addRepayment: vi.fn(),
  updateRepayment: vi.fn(),
  deleteRepayment: vi.fn(),
  markRecoverable: vi.fn(),
  unmarkRecoverable: vi.fn(),
  writeOffRecoverable: vi.fn(),
  reopenRecoverable: vi.fn(),
}));

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildExpenseMcpServer } from "./mcp-server";

async function connect() {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = buildExpenseMcpServer({});
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content?.[0];
  return first && first.type === "text" ? first.text : "";
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.EXPENSE_MCP_WRITE;
  mocks.listCategories.mockResolvedValue([
    {
      id: "c1",
      name: "Food & Dining",
      excluded_from_spend: false,
      subcategories: [{ id: "s1", name: "Delivery" }],
    },
  ]);
  mocks.getSummary.mockResolvedValue({
    period: { type: "month", key: "2026-11", label: "November 2026" },
    totals: { counted_spend: 1234 },
  });
  mocks.getTracked.mockResolvedValue({
    spend_class: "tracked",
    total: 5000,
    by_category: [],
  });
  mocks.createTransaction.mockResolvedValue({ id: "new-tx" });
});

afterEach(() => {
  delete process.env.EXPENSE_MCP_WRITE;
});

describe("expense MCP server", () => {
  it("advertises the read and guarded write tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "transactions.list",
        "transactions.summary",
        "tracked.list",
        "insights.get",
        "budgets.get",
        "budgets.status",
        "recoverables.list",
        "emis.list",
        "categories.list",
        "ignored.list",
        "transactions.create",
        "transactions.soft_delete",
        "repayments.add",
      ])
    );
  });

  it("returns JSON from a read tool", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "transactions.summary",
      arguments: { period: "2026-11" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).totals.counted_spend).toBe(1234);
  });

  it("returns tracked (savings) totals", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "tracked.list",
      arguments: { period: "2026-11" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).total).toBe(5000);
  });

  it("serves the categories resource", async () => {
    const client = await connect();
    const result = await client.readResource({ uri: "expense://categories" });
    const content = result.contents[0];
    const text = "text" in content ? content.text : "";

    expect(JSON.parse(text)[0].name).toBe("Food & Dining");
  });

  it("serves period summary resources", async () => {
    const client = await connect();
    const result = await client.readResource({
      uri: "expense://summary/month/2026-11",
    });
    const content = result.contents[0];
    const text = "text" in content ? content.text : "";

    expect(JSON.parse(text).totals.counted_spend).toBe(1234);
    expect(mocks.getSummary).toHaveBeenCalledWith({ period: "2026-11" });
  });

  it("serves tracked-expense resources", async () => {
    const client = await connect();
    const result = await client.readResource({
      uri: "expense://tracked/month/2026-11",
    });
    const content = result.contents[0];
    const text = "text" in content ? content.text : "";

    expect(JSON.parse(text).total).toBe(5000);
  });

  it("does not generate a model call for a missing insights resource", async () => {
    const client = await connect();
    await expect(
      client.readResource({ uri: "expense://insights/month/2026-11" })
    ).rejects.toThrow();
  });

  it("denies write tools when EXPENSE_MCP_WRITE is not set", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "transactions.create",
      arguments: {
        amount: 100,
        merchant: "Cafe",
        date: "2026-11-20",
        category: "Food & Dining",
      },
    });

    expect(result.isError).toBe(true);
    expect(mocks.createTransaction).not.toHaveBeenCalled();
  });

  it("allows write tools when EXPENSE_MCP_WRITE=1", async () => {
    process.env.EXPENSE_MCP_WRITE = "1";
    const client = await connect();
    const result = await client.callTool({
      name: "transactions.create",
      arguments: {
        amount: 100,
        merchant: "Cafe",
        date: "2026-11-20",
        category: "Food & Dining",
      },
    });

    expect(result.isError).toBeFalsy();
    expect(mocks.createTransaction).toHaveBeenCalledOnce();
  });
});
