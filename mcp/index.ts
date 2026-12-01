#!/usr/bin/env node
/**
 * Local MCP server over stdio.
 *
 * There is no network listener. The process boundary is the authentication:
 * the server refuses to start unless `EXPENSE_MCP_ENABLE=1` and a database URL
 * are present. `EXPENSE_MCP_WRITE=1` additionally exposes write tools.
 *
 * stdout carries JSON-RPC frames only; all logging goes to stderr.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  isStdioMcpEnabled,
  isStdioWriteEnabled,
} from "../src/lib/agent/config";
import { buildExpenseMcpServer } from "../src/lib/agent/mcp-server";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!isStdioMcpEnabled()) {
  fail(
    "Refusing to start: set EXPENSE_MCP_ENABLE=1 to serve the expense tracker over stdio."
  );
}

if (!process.env.DATABASE_URL) {
  fail("Refusing to start: DATABASE_URL is not set.");
}

const handle = serveStdio(
  (ctx) => buildExpenseMcpServer({ authInfo: ctx.authInfo }),
  {
    onerror: (error) => console.error("MCP stdio error:", error),
  }
);

console.error(
  `expense-tracker MCP server ready on stdio (${
    isStdioWriteEnabled() ? "read+write" : "read-only"
  }). Logs are on stderr.`
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}
