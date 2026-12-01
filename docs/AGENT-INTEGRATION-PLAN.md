# Agent Integration Plan — MCP + Public API for Expense Tracker

> **Status:** Implemented (2026-11-30)
> **Date:** 2026-11-30
> **Author:** AI-assisted analysis of this codebase + MCP spec (2026-07-28) research

## 1. Goal

Let an AI agent **outside** this app — Claude Desktop, VS Code, Cursor, an
`mcpify`/`smithery` host, a chat assistant, or any MCP- or HTTP-speaking
automation — query *and act on* the tracked finance data, and surface insights
anywhere, not just inside the dashboard.

Concretely, three deliverables:

1. **A read-mostly REST API** (`/api/v1/*`) — boring, stable, well-audited HTTP,
   usable by anything that can `curl`.
2. **A local MCP server** (`stdio`) — for personal use from Claude Desktop /
   whatever host on the same machine, with the least possible surface area and a
   "no secrets in your agent host" posture.
3. **A remote MCP endpoint** (`streamable HTTP`, OAuth 2.1) — for use from any
   network location, with proper audience-bound bearer tokens and scoped
   read/write separation.

Both MCP surfaces expose the **same backing toolset**, which itself is a thin
wrapper over the existing pure logic in `src/lib/*`. The REST API and the MCP
tools share one "service layer" so behavior is identical regardless of caller.

---

## 2. Why this works well with the existing codebase

The app is already unusually close to "agent-ready":

- **All domain logic lives in `src/lib/*` as pure-ish functions** — spend
  classification (`spend.ts`), recoverables (`recoverable.ts`), EMI
  (`emi.ts`), overage (`overage.ts`), insights stats
  (`insights-stats.ts` + `insights-stats-pure.ts`), period math
  (`insights-period.ts`). These import Prisma but are input→output shaped and
  already exclude PAPR fields. They are the natural "service layer" an API and
  MCP tools can both call without touching React components.
- **Zod is already the schema currency** (`src/lib/schemas.ts`, zod v4). MCP
  tool input schemas are JSON Schema — Zod emits those natively. Same library
  family, no new validation idiom.
- **Insights are already computed as structured aggregates before any LLM call**
  (`computeInsightStats` → `stats`, then a prose model). An external agent can
  consume the **pre-computed `stats` + cached `summary/trends/anomalies`** and
  reason about them itself — no need to re-run the OpenRouter model, and no
  chance of an external agent forcing an unbounded AI call.
- **Single-user, single-password** (`auth.ts`). There is one principal. This
  drastically simplifies the authorization model — see §5.
- **An existing "chunked run" + `FOR UPDATE SKIP LOCKED` pattern**
  (`pipeline-run.ts`) shows the codebase already understands serverless-scoped
  background work, relevant if we later expose a "run this analysis" tool.
- **Delete is already soft-delete with tombstones** (`ignore.ts`), so even a
  write-path bug from an agent cannot hard-delete source emails; existing safety
  nets apply.

---

## 3. Key design decisions

### D1. One service layer, three thin surfaces

```
                    ┌────────────────────────────────────┐
                    │   src/lib/agent/service.ts         │  ← new, single
                    │   (read + guarded-write operations, │     source of truth
                    │    Zod-typed, returns DTOs)          │
                    └───────┬───────────────┬─────────────┘
                            │               │
              ┌─────────────▼──────┐  ┌─────▼────────────────┐
              │ /api/v1/* (REST)   │  │ MCP tools (stdio +    │
              │ route handlers     │  │ remote HTTP)          │
              └────────────────────┘  └──────────────────────┘
```

- No surface reaches into Prisma or React. Prisma stays behind the service
  layer. This keeps agent traffic on the same scales/derived values as the UI.
- The service layer reuses `computeInsightStats`, `effectiveSpend`,
  `outstandingAmount`, `periodBounds`, etc. — **no re-implementation of money
  math** (stale money math is the fastest way an integration becomes subtly
  wrong).

### D2. Agents read *aggregates*, not raw email bodies

The single biggest privacy/security lever: **the extraction prompts and raw bank
email text never leave the app.** The `SkippedEmail.body_snippet` and the email
pipeline stays internal. What an external agent sees is the same pre-computed,
already-anonymized-by-aggregation view the insights model sees today: amounts,
merchants, categories, dates. No `email_message_id` correlation to inbox
content is exposed.

### D3. Writes are opt-in, scoped, and never bypass invariants

- Default: **read-only**. Agents can answer "how much did I spend on Swiggy" with
  zero write capability.
- Write capability is a **separate, narrower scope/token/KV switch** (§5).
- Even with write, the toolset goes **through** `resolveCategoryIds`,
  `moveTransactionsToIgnored`, `revalidateAppPaths`-equivalents, etc. — the same
  invariants as the web UI. We do **not** hand agents raw `prisma.transaction.update`.

---

## 4. Tool/resource surface (the actual "what")

Model the MCP surface as **tools** for actions/computations and **resources**
for stable, linkable data blobs. REST gets the same operations as paths.

### 4.1 Tools (MCP) / endpoints (REST) — read

| Tool | REST | Notes |
|---|---|---|
| `transactions.list` | `GET /api/v1/transactions` | month/year or date range, paginated, filtered by category/merchant/is_cc_payment/needs_review. Never returns `email_message_id`, `confidence_score` is returned but flagged. |
| `transactions.summary` | `GET /api/v1/summary` | counted vs tracked-not-counted totals, category breakdown, top merchants, CC-payment and EMI treatment. Pure `computeInsightStats`-style output. |
| `insights.get` | `GET /api/v1/insights?period=` | cached `Insight` row (summary/trends/anomalies/suggestions) + `stats`. If stale, `force=true` triggers the same generation path the UI uses. |
| `budgets.get` | `GET /api/v1/budgets` | current + history. |
| `budgets.status` | `GET /api/v1/budgets/status?month=&year=` | budget vs counted spend, over/under. |
| `recoverables.list` | `GET /api/v1/recoverables` | counterparty groups with outstanding/repaid. |
| `emis.list` | `GET /api/v1/emis` | running EMI schedule per purchase. |
| `categories.list` | `GET /api/v1/categories` | parent/subcategory tree incl. excluded-from-spend flags. |
| `ignored.list` | `GET /api/v1/ignored` | soft-deleted items + days-left (read-only). |

### 4.2 Tools — write (opt-in, scope `write`)

| Tool | REST | Why it's safe |
|---|---|---|
| `transactions.create` | `POST /api/v1/transactions` | mirrors `createTransaction` (`source: "api"`), dedup guard present |
| `transactions.update` | `PATCH /api/v1/transactions/:id` | mirrors `updateTransaction` |
| `transactions.soft_delete` | `DELETE /api/v1/transactions/:id` | **soft-delete only** → `IgnoredTransaction` tombstone; never hard-delete |
| `transactions.bulk_categorize` | `POST /api/v1/transactions:bulk-categorize` | mirrors `bulkUpdateTransactionCategory` |
| `transactions.approve` | `POST /api/v1/transactions/:id/approve` | clears `needs_review` |
| `budgets.set` | `PUT /api/v1/budgets` | mirrors `setBudget` (upsert) |
| `repayments.add` / `repayments.update` / `repayments.delete` | `POST/PATCH/DELETE /api/v1/transactions/:id/repayments…` | mirrors the three repayment actions |
| `mark_recoverable` / `unmark_recoverable` / `write_off` | `POST /api/v1/transactions/:id/recoverable…` | mirrors actions |

**Deliberately NOT exposed to agents (any scope):** Gmail credentials, raw email
fetch, `process-emails` runs, category tree *destructive* ops (merge/delete),
ignored purge-now, `db:seed`. The email pipeline stays cron/UI-only — it's the
highest-blast-radius surface and agents don't need it.

### 4.3 Resources (MCP) / stable GETs (REST)

- `expense://insights/{type}/{key}` → the cached insight for a month/year
  (aligns to `Insight.period_type`/`period_key`).
- `expense://summary/{type}/{key}` → the stats blob behind an insight.
- `expense://categories` → the live category tree (useful for the agent to
  suggest valid categories before writing).
- Each resource URI is **content-addressed by period**, so an agent can link and
  re-read deterministically, and MCP caching (`ETag`/`_meta`) can short-circuit
  re-fetches.

---

## 5. Security model (the core of this plan)

### 5.0 Threat model recap

Sensitive data at stake: full personal spending history, merchants, amounts,
recoverables (who owes you money), budgets. Single owner. Threat actors:
- untrusted/malicious MCP host or agent on the same box (stdio),
- leaked bearer tokens from a remote client,
- a remote host that should be read-only attempting writes,
- prompt-injection attempts to exfiltrate or mutate.

### 5.1 Local `stdio` MCP server

- **No network listener at all.** stdin/stdout only. This removes SSRF, network
  scanning, and token-theft-by-interception classes.
- Auth = **process boundary** + a cheap shared secret read from the environment:
  the server refuses to expose data unless `EXPENSE_MCP_TOKEN` is set and
  (optionally) matches nothing externally — for stdio the "token" is effectively
  "the user launched it." We gate by **presence of `DATABASE_URL` + explicit
  `EXPENSE_MCP_ENABLE=1`** so a stray local invocation can't accidentally ship
  data.
- **Local host hardening** (from MCP *Local Server Security*): never write to
  stdout except the JSON-RPC frames; `console.error` only; no secrets echoed.
- Scope: default `read`; a `EXPENSE_MCP_WRITE=1` env var enables write tools. A
  single boolean is enough for one owner on one box.

### 5.2 Remote MCP endpoint (`streamable HTTP`) — least privilege by default

Follow the MCP **2026-07-28** authorization model (OAuth 2.1 resource server):

- Serve at `/mpc` (or `/api/mcp`) over **streamable HTTP** (`200` on
  initialize, and MCP protocol version negotiation).
- **No OAuth = no data.** Every request must carry
  `Authorization: Bearer <token>`. No anonymous read mode.
- On an unauthenticated request, return **401 with
  `WWW-Authenticate: Bearer`** pointing at
  `/.well-known/oauth-protected-resource` per RFC 9728 §5.1, and implement the
  protected-resource-metadata document (`authorization_servers`, `resource`).
- **Validate the `aud` claim.** Reject any token not issued for *this* resource
  (`resource` indicator bound to the canonical server URI). This is the
  `Token Passthrough` / audience-binding mitigation from the spec — critical so
  a token minted for some other MCP server can't be replayed here.
- Scopes (see D3): `expense.read` and `expense.write`. Issue and challenge with
  `scope` on the `WWW-Authenticate` header. Read is the default grant; `write`
  must be separately consented.
- **Token shape (decided):** the app *is* its own authorization server, using the
  **client-credentials** flow (SEP-1046) for machine-to-machine access. No
  refresh tokens, no human authorization-code UX — this is a single-owner app,
  and the owner mints long-lived *client credentials* (id + secret) out-of-band
  in the app's env, which exchange for **short-lived JWTs (15–60 min)** at the
  token endpoint. The JWT carries `aud` = the app's canonical resource URI and a
  restricted `scope`. Client credentials themselves are stored only in the
  app's env / the owner's secret manager, **never** embedded in an MCP client
  config header that might be committed. Host configs use an env-var reference
  or the token endpoint, not an inline secret.

### 5.3 What the app does NOT have to do (but must plan for if scoped up)

- **Dynamic Client Registration** is **deprecated** in the 2026-07-28 spec and
  is a `confused deputy` foot-gun. Do **not** implement it. Use a
  **pre-registered single client id** (this is a single-user app — one client,
  one user, done). This sidesteps the entire static-client-ID attack class
  described in the security best-practices doc.
- **No token passthrough:** the MCP server is the OAuth *resource server* for its
  own tokens only. If we later add agent→Gmail, the Gmail token is a *separate*
  upstream token the server holds; the agent's bearer token never maps to it.

### 5.4 Cross-cutting hardening (applies to both surfaces + REST)

1. **Rate limiting & budget per token/IP** — the MCP endpoint and REST share a
   token-bucket keyed on the authenticated principal. Guards against a runaway
   agent loop (a very real failure mode: agents retry aggressively).
2. **Output allow-list / redaction** — a shared serializer drops
   `email_message_id`, `snapshot` internals, and anything PAPR, before any
   response leaves. Enforced in the service layer, not per-route.
3. **Input validation is Zod end-to-end** — every tool arg and every REST body
   is parsed by a Zod schema → `safeParse`, so malformed input 400s before
   touching Prisma. No `as` casts on agent input.
4. **No raw AI passthrough** — agents get `stats` and cached prose. If we later
   add a tool like `insights.ask` (free-text), it runs the **same
   pre-computed-stats prompt** server-side with the `insightsModel()`, never
   forwarding arbitrary agent text to open-ended model calls. This keeps the
   ZDR/privacy guarantees in `ai-config.ts` intact.
5. **Audit log** — a small `AgentAuditEvent`-style table (or structured log)
   records `{ principal, tool/endpoint, args-hash, result-count, ts }` for every
   write and every denied request. Single-user still needs this for "what did my
   agent change while I wasn't looking."
6. **Secrets hygiene** — tokens live in env vars only; MCP `Authorization`
   header secrets are never logged; the existing `.env`-only convention extends
   to `MCP_*` vars.
7. **ZDR continuity** — external agents that trigger the `insights` tool go
   through the app's `insightsModel()` (which already enforces ZDR /
   data-collection-deny). We do **not** let an agent drive OpenRouter directly.

### 5.5 Concrete security checklist (to implement, not just document)

- [ ] `aud` claim validated against canonical resource URI on every request
- [ ] `401` + RFC 9728 `WWW-Authenticate: Bearer` on missing/invalid token
- [ ] `403` + `scope="expense.write"` challenge on write tools with read-only token
- [ ] read/write scope split enforced in middleware, not just tool metadata
- [ ] pre-registered single client (no DCR)
- [ ] `client_credentials` token endpoint; short-lived JWTs only (no refresh)
- [ ] client secret only in env; never in committed host config or headers
- [ ] Zod parsing on every external input; no unchecked casts
- [ ] shared serializer redacts `email_message_id`/`snapshot`/PAPR fields
- [ ] rate limiting keyed on principal
- [ ] audit log for writes + denials
- [ ] stdio server writes JSON-RPC to stdout only (logs to stderr)
- [ ] SSRF note: remote server only fetches its own DB; no URL-fetch tools exposed

---

## 6. Implementation phases

### Phase 0 — Foundation (1–2 days)

- Add deps: `@modelcontextprotocol/sdk` (or the higher-level
  `@modelcontextprotocol/server` per the 2026 TS quickstart), `zod` already
  present. Add a token/JWT lib only if implementing OAuth ourselves; otherwise
  plan the authz-server piece.
- `src/lib/agent/service.ts`: the read service layer + DTO serializers +
  redaction. Unit tests co-located (`service.test.ts`) asserting redaction and
  money-math reuse.
- `src/lib/agent/schemas.ts`: Zod schemas for all tool inputs (reuse
  `src/lib/schemas.ts` where shapes overlap).

### Phase 1 — REST API (2–3 days)

- `src/app/api/v1/**/route.ts` for the read set first, then guarded writes.
- Add `/api/v1` to `middleware.ts` matcher review — decide auth strategy
  explicitly (see Phase 4 note: REST uses the same bearer/principal as MCP, and
  is **not** covered by the session-cookie matcher exclusion).
- OpenAPI/typed client via the existing route typed-return convention.
- Tests: request-level tests mocking the service layer.

### Phase 2 — Local stdio MCP server (1–2 days)

- `mcp/` (or `src/mcp/`) entry: `serveStdio(createServer)` pattern, tools wired
  to `service.ts`.
- Env gating (`EXPENSE_MCP_ENABLE=1`, `EXPENSE_MCP_WRITE=1`).
- `mcp` package script: `"mcp": "node --import tsx mcp/index.ts"` (dev) /
  compiled `dist` (prod). Document Claude Desktop / VS Code config snippet.

### Phase 3 — Remote streamable-HTTTP MCP endpoint (2–3 days)

- `src/app/api/mcp/route.ts` (or `/mpc`) streaming transport.
- Auth middle end: bearer validation, `aud` check, scope check, 401/403 headers.
- `/.well-known/oauth-protected-resource` route (RFC 9728).
- **Self-issued authorization server** (decided): a `token` endpoint
  (`POST /oauth/token`) implementing the `client_credentials` grant
  (SEP-1046). It verifies the static client id + `client_secret` (from env)
  and mints a short-lived JWT with `aud` = canonical resource URI and `scope`
  (`expense.read` or `expense.read expense.write`). No dynamic client
  registration, no authorization-code/refresh flows. The resource-server side
  stays fully spec-compliant regardless, so a later swap to a managed IdP is
  possible without changing the resource server.
- Load-test one tool with the MCP Inspector CLI to confirm modern-era (`2026-07-28`)
  handshake.

### Phase 4 — Hardening + docs (1 day)

- Rate limiter, audit log, redaction tests, `.env.example` additions.
- Migration for the audit table (if persisted): `npm run db:migrate`.
- `docs/mcp.md` + `docs/api-v1.md` (user-facing), plus a `claude_desktop_config.json`
  example and a remote `{"type":"http","url":"...","headers":{...}}` example.

### Suggested total: ~1.5–2 weeks, with Phases 0–2 independently shippable.

---

## 7. New files (proposed layout)

```
src/lib/agent/
  service.ts          # single service layer (read + guarded writes)
  schemas.ts          # Zod inputs (reuse src/lib/schemas.ts)
  serialize.ts        # DTO mappers + redaction allow-list
  token.ts            # bearer token issue/validate, aud + scope checks
  rate-limit.ts       # token bucket keyed on principal
  audit.ts            # write/deny audit sink
src/app/api/v1/
  transactions/route.ts
  transactions/[id]/route.ts
  summary/route.ts
  insights/route.ts
  budgets/route.ts
  ...
src/app/api/mcp/route.ts            # streamable-HTTP transport + auth
src/app/api/oauth/token/route.ts    # self-issued client_credentials token endpoint
src/app/api/.well-known/oauth-protected-resource/route.ts
mcp/index.ts                         # stdio entry point
prisma/migrations/..._agent_audit/   # optional audit table
docs/mcp.md, docs/api-v1.md
```

Notes:
- `src/components/ui/*` untouched (as required).
- No changes to the Prisma *data* schema are required for Phase 0–3 read work;
  the only optional migration is the audit table.
- `src/app/actions.ts` stays the UI write path; the service layer may internally
  call its exported helpers (actions are `"use server"` but callable from server
  code) or better, factor shared logic into `src/lib/*` where it doesn't already
  live.

---

## 8. Risks & mitigations

| Risk | Mitigation |
|---|---|
| Agent loop burns quota/latency (rate limiting) | token-bucket per principal; hard cap on `insights.force` calls |
| Leaked remote token | short TTL, single-purpose `aud`, refresh rotation, audit |
| Agent prompt-injection tries open-ended AI/data exfil | no raw-email exposure; insights go through precomputed-stats path only |
| Scope creep turns this into a general RAG over bank emails | explicit non-goal (§4.2 "not exposed") pinned in docs |
| stdio server accidentally on network | stdio-only transport; no listen; env gate |
| Divergent money math across surfaces | every surface calls `service.ts`; no bespoke SQL in route handlers |
| Secrets in agent host config | token only in `.env`; docs show env-ref, never inline secret |

---

## 9. Non-goals (explicit)

- No multi-user / multi-tenant authz (stays single-user; one client id).
- No Dynamic Client Registration (deprecated + confused-deputy risk).
- No repo-wide "agent framework" (no LangChain/crew wrapper) — we provide a
  protocol surface, the host brings its own agent.
- No exposing the raw Gmail/email pipeline to external agents.
- No investment advice tools — insights remain descriptive (consistent with the
  existing prompt's "do not give financial advice" rule).

---

## 9.5 New env vars

```
EXPENSE_MCP_ENABLE=1              # stdio server gate (must be set to serve)
EXPENSE_MCP_WRITE=1               # optional: enable write tools on stdio
MCP_CLIENT_ID=...                 # pre-registered client id (remote token endpoint)
MCP_CLIENT_SECRET=...             # client secret (env/secret-manager only)
MCP_TOKEN_TTL_SECONDS=900         # access-token lifetime (default 15m)
MCP_RESOURCE_URI=https://...      # canonical resource URI stamped into token `aud`
MCP_RATE_LIMIT_RPS=5              # per-principal request budget
```

All optional; the app runs exactly as today with none of them set.

---

## 10. References consulted

- MCP spec 2026-07-28: `basic/authorization` (OAuth 2.1 resource server,
  RFC 9728/8707/8414/9068), `basic/transports/streamable-http`,
  `server/tools` + `resources`.
- MCP *Security Best Practices* (draft): confused deputy, token passthrough,
  SSRF, state-handle hijacking, scope minimization, OAuth URL validation.
- MCP *Build an MCP server* (TypeScript tab): `@modelcontextprotocol/server`,
  `serveStdio`, `registerTool` with Zod `inputSchema`.
- Codebase: `src/lib/{spend,recoverable,emi,overage,insights-*,ai,ai-config}.ts`,
  `src/app/actions.ts`, `src/middleware.ts`, `src/lib/session-cookie.ts`,
  `src/app/api/{process-emails,debug/runs}/route.ts`, `prisma/schema.prisma`.