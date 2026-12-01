# MCP server

Two MCP surfaces over the **same** toolset:

1. **Local stdio** — for Claude Desktop / VS Code / Cursor on the same machine.
   No network listener.
2. **Remote streamable HTTP** — authenticated with a short-lived bearer token.

All tools and resources are built in `src/lib/agent/mcp-server.ts` and call the
service layer in `src/lib/agent/service.ts`. The email pipeline (Gmail fetch,
raw bodies, `process-emails`) is **never** exposed.

## Local stdio

```bash
# .env must contain DATABASE_URL (and the usual app vars)
EXPENSE_MCP_ENABLE=1 npm run mcp
```

`EXPENSE_MCP_ENABLE=1` is a hard gate: without it the process exits before it
can serve any data. Write tools are off unless you also set
`EXPENSE_MCP_WRITE=1`.

`npm run mcp` runs `node --env-file-if-exists=.env --import tsx mcp/index.ts`.
stdout carries JSON-RPC frames only; logs go to stderr.

### Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "expense-tracker": {
      "command": "npm",
      "args": ["run", "mcp"],
      "cwd": "/Users/you/work/expense_tracker",
      "env": {
        "EXPENSE_MCP_ENABLE": "1",
        "EXPENSE_MCP_WRITE": "1"
      }
    }
  }
}
```

Keep secrets in the project `.env` (or your secret manager), never inline in the
host config.

## Remote streamable HTTP

Enable the endpoint by setting a pre-registered client and the canonical
resource URI:

```bash
MCP_CLIENT_ID=expense-agent
MCP_CLIENT_SECRET=<random-secret>
MCP_RESOURCE_URI=https://expenses.example.com/api/mcp
MCP_TOKEN_SECRET=<dedicated-signing-secret>   # optional, falls back to AUTH_SECRET
```

1. Mint a token with the `client_credentials` grant:

```bash
TOKEN=$(curl -s -X POST https://expenses.example.com/api/oauth/token \
  -H 'content-type: application/x-www-form-urlencoded' \
  -d 'grant_type=client_credentials' \
  -d "client_id=$MCP_CLIENT_ID" \
  -d "client_secret=$MCP_CLIENT_SECRET" \
  -d 'scope=expense.read expense.write' | jq -r .access_token)
```

2. Point the host at the endpoint:

```json
{
  "mcpServers": {
    "expense-tracker": {
      "type": "http",
      "url": "https://expenses.example.com/api/mcp",
      "headers": { "Authorization": "Bearer ${EXPENSE_MCP_TOKEN}" }
    }
  }
}
```

Tokens are short-lived (default 15 min). Re-mint from the token endpoint rather
than putting the client secret in the host config.

### Discovery

- `GET /.well-known/oauth-protected-resource` (RFC 9728)
- `GET /.well-known/oauth-protected-resource/api/mcp`
- `GET /.well-known/oauth-authorization-server` (RFC 8414)

A 401 advertises the protected-resource metadata URL via
`WWW-Authenticate: Bearer resource_metadata="…"`.

## Tools

Read tools require `expense.read`. Write tools require `expense.write`; a
read-only token receives an `insufficient_scope` challenge (HTTP 403), and the
stdio server refuses writes unless `EXPENSE_MCP_WRITE=1`.

### Read

| Tool | Purpose |
|---|---|
| `transactions.list` | Filtered, paginated transactions (no email ids). |
| `transactions.summary` | Counted / tracked-not-counted / CC / review / EMI / recoverable totals + breakdowns. `tracked.by_category` covers savings/investments separately. |
| `tracked.list` | Tracked, not counted expenses (savings/investments) + virtual EMI installments, with totals and category breakdown. |
| `insights.get` | Cached insight prose + stats. `force=true` regenerates (rate-limited). |
| `budgets.get` | All budget rows. |
| `budgets.status` | Budget vs counted spend + carryover overage. |
| `recoverables.list` | Counterparty groups with outstanding/repaid. |
| `emis.list` | EMI progress + full schedule. |
| `categories.list` | Live category tree + exclusion flags. |
| `ignored.list` | Soft-deleted transactions + days left. |

### Write

| Tool | Notes |
|---|---|
| `transactions.create` | Manual transaction (`source: "api"`), dedup guard. |
| `transactions.update` | Patch fields / category. |
| `transactions.soft_delete` | Tombstone only; never hard-delete. |
| `transactions.bulk_categorize` | Up to 500 ids. |
| `transactions.approve` | Clear `needs_review`. |
| `budgets.set` | Upsert monthly budget. |
| `repayments.add` / `update` / `delete` | Recompute recovery status. |
| `transactions.mark_recoverable` / `unmark_recoverable` / `write_off` / `reopen_recoverable` | Recoverable lifecycle. |

## Resources

| URI | Contents |
|---|---|
| `expense://categories` | Category tree JSON. |
| `expense://summary/{type}/{key}` | Summary blob. `type=month|year`, `key=YYYY-MM|YYYY`. |
| `expense://tracked/{type}/{key}` | Tracked, not counted expenses for a period. |
| `expense://insights/{type}/{key}` | Cached insight JSON. Never triggers a model call. |

## Security model

- **No anonymous remote access.** Every HTTP request needs a bearer token.
- **Audience binding.** The token `aud` must equal `MCP_RESOURCE_URI`; tokens
  minted for another server are rejected (no token passthrough).
- **Scoped writes.** `expense.write` is enforced by the HTTP gate and each
  write tool's scope challenge; the stdio server additionally gates on
  `EXPENSE_MCP_WRITE`.
- **No dynamic client registration.** One pre-registered client id/secret.
- **Rate limiting.** Token bucket per principal (`MCP_RATE_LIMIT_RPS`), plus a
  cooldown on `insights.get?force=true`.
- **Audit.** Writes and denials emit a structured `agent_audit` line to stderr
  with a hash of the arguments — never the arguments themselves.
- **Redaction.** Responses are built by an explicit allow-list; email message
  ids, snapshots and raw email bodies are dropped in the service layer.
- **No SSRF surface.** The server only reads its own database; there are no
  URL-fetch tools.

## Environment variables

See `.env.example`. Everything is optional; the app runs as today with none of
these set.

| Variable | Default | Purpose |
|---|---|---|
| `EXPENSE_MCP_ENABLE` | unset | Must be `1` to start the stdio server. |
| `EXPENSE_MCP_WRITE` | unset | `1` enables stdio write tools. |
| `MCP_CLIENT_ID` | unset | Pre-registered client id. |
| `MCP_CLIENT_SECRET` | unset | Client secret (env only). |
| `MCP_RESOURCE_URI` | `<origin>/api/mcp` | Token `aud`. Set explicitly in production. |
| `MCP_TOKEN_TTL_SECONDS` | `900` | Access-token lifetime. |
| `MCP_TOKEN_SECRET` | `AUTH_SECRET` | JWT signing secret. |
| `MCP_RATE_LIMIT_RPS` | `5` | Per-principal request budget. |
| `MCP_INSIGHTS_FORCE_COOLDOWN_SECONDS` | `60` | Minimum spacing for forced insight generation. |
