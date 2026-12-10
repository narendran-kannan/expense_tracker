# AGENTS.md — Expense Tracker

Single-user Next.js 16 dashboard that parses Indian bank alert emails (Gmail API) with Gemini AI to extract debits.

## Stack quirks worth knowing

- Next.js 16 (App Router), React 19, TypeScript strict
- Prisma 7 (PostgreSQL) — client generated to `src/generated/prisma/`, import via `@/lib/prisma`
- NextAuth v5 beta (credentials provider, single password)
- Vercel AI SDK + `@openrouter/ai-sdk-provider` (`ai` v6 → provider v2.x) with Zod schemas for structured output
- Tailwind CSS 4 + shadcn/ui (new-york style) — do NOT hand-edit `src/components/ui/*`
- Dev/prod port is **3003**, not 3000 (README still says 3000 — config is the source of truth)
- Node 24 (`.nvmrc` / `mise.toml`)

## Commands

```bash
npm run dev                          # next dev on :3003 with --inspect
npm run build                        # prisma generate -> migrate deploy -> sync categories -> next build
npm run lint                         # eslint flat config (next core-web-vitals + typescript)
npm test                             # vitest run (one-shot)
npm run test:watch                   # vitest watch
npx vitest run src/lib/email.test.ts # single file
npx vitest run -t "parses dd-Mon"    # by test name
npx tsc --noEmit                     # type check (no script — run directly)
mise run check                       # lint + tsc + test (mise users)

npm run db:push                      # dev: sync schema without migration
npm run db:migrate                   # prisma migrate dev (create migration)
npm run db:sync-categories           # idempotent; seeds default Category rows
npm run db:backfill-categories:dry   # dry-run legacy → categoryId backfill
npm run db:backfill-categories       # real backfill (upgrade-only, not per-deploy)
npm run db:seed                      # POSTs to localhost:3003/api/seed — server must be running
```

After changes, run: `npm run lint && npx tsc --noEmit && npm test`. Run `npm run build` before declaring a deploy-affecting change done — it executes migrations.

In production NEVER use `prisma db push`; `npm run build` runs `prisma migrate deploy`. See `DEPLOYMENT.md` and `UPGRADING.md`.

## Layout

```
src/
  app/
    page.tsx              # Dashboard (RSC). searchParams is Promise<...> (Next 16 async)
    actions.ts            # "use server" — all DB writes; revalidates /, /analytics, /categories
    analytics/page.tsx
    categories/           # category management page
    debug/                # email pipeline debugger — drives chunked runs and polls
    ignored/              # soft-deleted transactions + restore / purge-now
    import/               # XLSX import flow (uses xlsx lib)
    login/page.tsx
    api/
      auth/[...nextauth]/
      process-emails/     # GET — Gmail → AI → DB in one shot (cron). Bearer CRON_SECRET in prod
      debug/runs/         # POST create run, GET resume; [id]/step polls work, [id]/cancel stops
      seed/               # POST — disabled when NODE_ENV=production
  components/             # client components, co-located *.test.tsx
    ui/                   # shadcn primitives — generated, do not edit
  lib/
    prisma.ts             # singleton; auto-switches between PrismaPg adapter and Accelerate
    ai.ts                 # OpenRouter provider + model factory (server-only)
    ai-config.ts          # model ids per task (client-safe, env-overridable)
    auth.ts               # NextAuth credentials config
    schemas.ts            # Zod schemas — fields use .describe() for AI structured output
    categories.ts         # DEFAULT_CATEGORIES (source for db:sync-categories)
    email.ts              # html-to-text helpers
    gmail.ts              # Gmail OAuth client + mark-messages-read helper
    ignore.ts             # soft-delete tombstones, retention + full snapshot
    pipeline.ts           # per-email Gmail → AI → DB unit (prompt lives here)
    pipeline-run.ts       # DB-backed chunked runs: create/claim/step/cancel
    session-cookie.ts     # cheap session check for API routes
    date-extraction.ts    # regex + AI date reconciliation
  middleware.ts           # auth guard — allows /login, /api/auth, /api/process-emails, /api/seed
  generated/prisma/       # gitignored Prisma client output
prisma/
  schema.prisma           # 7 models: Category, Transaction, Repayment, Budget, SkippedEmail, IgnoredTransaction, Insight
  migrations/             # committed; required for prod
scripts/
  sync-categories.mjs       # run by npm build
  backfill-category-refs.mjs
```

## Conventions that aren't obvious

- Path alias `@/*` → `src/*`. Use it; do not use relative `../` across dirs.
- Prisma client import: `@/generated/prisma/client` (not `@prisma/client`).
- DB fields are snake_case (`is_cc_payment`, `confidence_score`, `needs_review`, `email_message_id`). TS code in `src/` is camelCase — preserve the mismatch.
- Server actions in `src/app/actions.ts` revalidate the app paths via the `revalidateAppPaths()` helper. Use it after mutations.
- Delete is a soft delete: `deleteTransaction` / `bulkDeleteTransactions` move the row to `IgnoredTransaction` and then delete it. The tombstone is what stops the overlapping Gmail search from re-importing the email. `restoreIgnoredTransaction` rebuilds the transaction (including repayments/EMI) from the `snapshot` JSON. The daily cron purges tombstones after `IGNORED_RETENTION_DAYS` (default 30); `/ignored` also offers per-row Delete forever. Do not bypass this with `prisma.transaction.delete` for user-facing deletes.
- Pipeline ignores: `processOneEmail` checks `IgnoredTransaction.email_message_id` before fetching Gmail, and optionally matches `match_fingerprint` rows by `(amount, merchant, day)` after extraction. An ignored email is marked read so `is:unread` stops returning it.
- Page components: `searchParams: Promise<{...}>` then `await searchParams` (Next.js 16 async params — easy to get wrong).
- Use `useTransition` for invoking server actions from client components.
- Prisma `Date` → serialize to ISO string before passing to client components.
- Currency/locale: `Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" })` everywhere.
- CC payments excluded from spend totals: `filter(t => !t.is_cc_payment)`. Don't double-count.
- EMI purchases (`is_emi`): the original lump-sum row is the source of truth; cost is spread across `emi_tenure_months` on read, never as stored installment rows. `effectiveSpend()` returns the start-month installment for an EMI row; later months come from `expandTransactionsForRange()` (analytics/insights) or `getEmiInstallmentsForMonth()` (dashboard). EMI installments are NOT `is_cc_payment` — the CC bill exclusion still applies to the bill payment, so each rupee counts once. EMI and recoverable are mutually exclusive. See `src/lib/emi.ts`.
- Transactions with `confidence_score < 0.8` get `needs_review: true` (auto-flagged).
- Dedup: by `email_message_id` (unique constraint) + `idx_dedup` on `(amount, merchant, date)`.
- The `/debug` page never runs the pipeline in one request. `POST /api/debug/runs` only reserves the Gmail message ids; the client then loops `POST /api/debug/runs/[id]/step`, and each step processes emails until its wall-clock budget (`DEBUG_STEP_BUDGET_MS`, default 40s) runs out. This keeps every request under Cloudflare's 100s origin timeout for wide windows like `newer_than:7d`. Items are claimed with `FOR UPDATE SKIP LOCKED`, so two tabs (or a retried request) cannot double-process an email. Writes are idempotent on `email_message_id`, so a step killed mid-email is safe to retry.

## Agent integration (REST + MCP)

- `src/lib/agent/service.ts` is the single service layer for `/api/v1/*`, the
  stdio MCP server (`mcp/index.ts`) and the remote MCP endpoint (`/api/mcp`).
  Do not query Prisma directly from those surfaces.
- `src/lib/agent/serialize.ts` is the redaction allow-list: `email_message_id`,
  `snapshot` and raw email bodies never leave the service layer.
- Auth is a self-issued HS256 JWT from `POST /api/oauth/token`
  (`client_credentials`), bound to `MCP_RESOURCE_URI` via `aud`. Scopes are
  `expense.read` / `expense.write`. `/api/v1`, `/api/mcp`, `/api/oauth` and
  `/.well-known` are excluded from the session-cookie middleware; they enforce
  bearer auth in the route handlers.
- The stdio server is gated by `EXPENSE_MCP_ENABLE=1` and optional
  `EXPENSE_MCP_WRITE=1`; it never opens a network listener.
- Reads reuse `effectiveSpend`, `outstandingAmount`, `emi*`, `overage*`; writes
  mirror the invariants in `src/app/actions.ts` (soft delete, category
  resolution, recovery status). See `docs/api-v1.md` and `docs/mcp.md`.

## Testing

Vitest 4, happy-dom, setup at `src/test-setup.ts` (loads `@testing-library/jest-dom`). Tests co-located as `*.test.ts(x)`. For component tests use `@testing-library/react` + `user-event`. Mock server actions with `vi.mock("@/app/actions", ...)`. Use `vi.setSystemTime()` for time-dependent tests and reset with `vi.useRealTimers()` + `vi.clearAllMocks()` in `afterEach`.

## Env vars

Required: `DATABASE_URL`, `AUTH_SECRET`, `AUTH_PASSWORD`.
Email: `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, optional `GMAIL_SEARCH_QUERY`.
AI: `OPENROUTER_API_KEY` (required). Optional model overrides: `OPENROUTER_MODEL_EXTRACTION`
(default `deepseek/deepseek-v4.1-flash-1017`), `OPENROUTER_MODEL_INSIGHTS`
(default `google/gemini-3.5-flash-lite`) and `OPENROUTER_MODEL_FIXES`
(default `deepseek/deepseek-v4-pro-0813` — stronger, for the monthly cleanup).
See `src/lib/ai-config.ts`.
Monthly fix: `FIX_AUTO_CONFIDENCE` (default `0.9`) is the auto-mode threshold;
`FIX_REJECT_SUPPRESS_DAYS` (default `90`) is how long a rejected proposal stays
suppressed so weekly runs don't re-propose it.
Privacy: `OPENROUTER_ZDR` / `OPENROUTER_ZDR_INSIGHTS` (default true) send
`provider.zdr` + `provider.data_collection: "deny"` on every call, so prompts only
reach Zero-Data-Retention endpoints. A model without a ZDR endpoint fails loudly
("No endpoints found matching your data policy"). Check with
`curl https://openrouter.ai/api/v1/endpoints/zdr | jq '.data[].model_id' | sort -u`.
Cron: `CRON_SECRET` (required to call `/api/process-emails` in prod; bypassed in dev).
Ignored: `IGNORED_RETENTION_DAYS` (optional, default `30`) is how long a delete
tombstone lives; the daily cron (and debug run creation) purges older rows.
Debug runs: `DEBUG_STEP_BUDGET_MS` (optional, default `40000`) caps how long a
single `/api/debug/runs/[id]/step` request spends processing before returning.
`DATABASE_URL` starting with `prisma+` triggers Accelerate path in `src/lib/prisma.ts`; otherwise PgAdapter is used and the `schema` query param is honored.

## Adding things

- New default categories: edit `src/lib/categories.ts`, then `npm run db:sync-categories` (idempotent; build runs it too).
- New shadcn primitive: `npx shadcn add <name>` — never hand-write into `src/components/ui/`.
- New Prisma migration: edit `prisma/schema.prisma`, then `npm run db:migrate` (dev). Commit the generated migration folder.
- New AI-extracted field: add to `src/lib/schemas.ts` with `.describe()`; the AI SDK uses descriptions as prompts.

## Related docs

- `README.md` — user-facing setup (note: says port 3000, actual is 3003)
- `DEPLOYMENT.md` — Vercel build command + what NOT to run per-deploy
- `UPGRADING.md` — category hierarchy migration steps for older installs
