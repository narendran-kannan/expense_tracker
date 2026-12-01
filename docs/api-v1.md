# REST API v1

A read-mostly HTTP API over the same data and money math as the dashboard.
Every response is constructed by `src/lib/agent/serialize.ts`, so pipeline-only
fields (`email_message_id`, `snapshot`, skipped-email bodies) are never exposed.

Base URL: `http://localhost:3003/api/v1` (dev) or your deployment origin.

## Authentication

`/api/v1/*` is **not** guarded by the browser session cookie. Every request
needs a short-lived bearer token:

```bash
# 1. Exchange the pre-registered client credentials for a token
curl -s -X POST http://localhost:3003/api/oauth/token \
  -H 'content-type: application/x-www-form-urlencoded' \
  -d 'grant_type=client_credentials' \
  -d 'client_id=expense-agent' \
  -d 'client_secret=…' \
  -d 'scope=expense.read'

# 2. Call the API
curl -s http://localhost:3003/api/v1/summary?period=2026-11 \
  -H "Authorization: Bearer $TOKEN"
```

- Grant type: `client_credentials` only. No refresh tokens, no authorization
  code flow, no dynamic client registration.
- Token TTL: `MCP_TOKEN_TTL_SECONDS` (default 900s).
- `aud` is bound to `MCP_RESOURCE_URI`; tokens minted for another server are
  rejected.
- Scopes: `expense.read` (default) and `expense.write`. A write grant also
  includes read. Read-only tokens receive `403 insufficient_scope` on writes.
- Discovery documents:
  - `GET /.well-known/oauth-protected-resource`
  - `GET /.well-known/oauth-authorization-server`

A missing/invalid token returns `401` with an RFC 9728
`WWW-Authenticate: Bearer resource_metadata="…"` challenge.

## Conventions

- Money is INR, rounded to 2 decimals.
- `month` in requests is **1–12**. Internally the app stores 0–11; budget DTOs
  expose both `month` (1–12) and `start_month` (0–11).
- Periods: `period=YYYY-MM` or `period=YYYY`. If omitted, the current month is
  used.
- Date ranges: `from=YYYY-MM-DD&to=YYYY-MM-DD` (both required). A date-only
  `to` is expanded to the end of that day.
- Unknown/invalid query or body fields are rejected by Zod with
  `400 validation_error` and a list of `{ path, message }` issues.

## Endpoints

### Read

| Method | Path | Description |
|---|---|---|
| `GET` | `/transactions` | Paginated transactions. Filters: `period`, `month`, `year`, `from`, `to`, `category`, `merchant`, `is_cc_payment`, `needs_review`, `spend_class` (`all`, `counted`, `tracked`, `cc_payment`), `limit` (≤500), `offset`. |
| `GET` | `/transactions/:id` | One transaction (with repayments). |
| `GET` | `/tracked` | **Tracked, not counted** expenses (savings/investments): real transactions in excluded categories plus virtual EMI installments, with totals and category breakdown. Same period/filter/pagination options as `/transactions`. |
| `GET` | `/summary` | Counted spend, tracked-not-counted (with `tracked.by_category`), CC payments, pending review, recoverable outstanding, EMI counts, category/merchant breakdowns, anomalies. |
| `GET` | `/insights` | Cached insight prose + stats. `force=true` regenerates through the app's ZDR model (rate-limited). |
| `GET` | `/budgets` | All budget rows. |
| `GET` | `/budgets/status` | Budget vs counted spend for `month`/`year`, plus carryover overage. |
| `GET` | `/recoverables` | Counterparty groups with outstanding/repaid totals. |
| `GET` | `/emis` | EMI purchases with progress and full schedule. |
| `GET` | `/categories` | Parent/subcategory tree + `excluded_from_spend`. |
| `GET` | `/ignored` | Soft-deleted transactions with `days_left`. |

### Write (`expense.write`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/transactions` | Create (`source: "api"`). Rejects exact amount/merchant/date duplicates with `409`. |
| `PATCH` | `/transactions/:id` | Update amount, merchant, date, category/subcategory, CC flag, remarks. |
| `DELETE` | `/transactions/:id` | **Soft delete** to `IgnoredTransaction`. `?match_fingerprint=true` also tombstones matching future emails. |
| `POST` | `/transactions/:id/approve` | Clear `needs_review`. |
| `POST` | `/transactions/bulk-categorize` | Body `{ ids, category, subcategory? }` (≤500 ids). |
| `POST` | `/transactions/:id/repayments` | Body `{ amount, date, note? }`. |
| `PATCH` | `/repayments/:id` | Body `{ amount?, date?, note? }`. |
| `DELETE` | `/repayments/:id` | Delete and recompute recovery status. |
| `POST` | `/transactions/:id/recoverable` | Body `{ counterparty, recoverable_amount? }`. |
| `DELETE` | `/transactions/:id/recoverable` | Remove recoverable metadata + repayments. |
| `POST` | `/transactions/:id/recoverable/write-off` | Mark written off. |
| `POST` | `/transactions/:id/recoverable/reopen` | Recompute from repayments. |
| `PUT` | `/budgets` | Body `{ month, year, amount }` (upsert). |

## Examples

```bash
# November 2026 summary
curl -s "http://localhost:3003/api/v1/summary?period=2026-11" \
  -H "Authorization: Bearer $TOKEN" | jq

# Tracked (savings/investments) for November 2026
curl -s "http://localhost:3003/api/v1/tracked?period=2026-11" \
  -H "Authorization: Bearer $TOKEN" | jq

# Swiggy transactions in a range
curl -s "http://localhost:3003/api/v1/transactions?from=2026-11-01&to=2026-11-30&merchant=swiggy" \
  -H "Authorization: Bearer $TOKEN" | jq

# Soft-delete a transaction
curl -s -X DELETE "http://localhost:3003/api/v1/transactions/$ID" \
  -H "Authorization: Bearer $WRITE_TOKEN" | jq

# Create a manual transaction
curl -s -X POST "http://localhost:3003/api/v1/transactions" \
  -H "Authorization: Bearer $WRITE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"amount":450,"merchant":"Cafe","date":"2026-11-20","category":"Food & Dining","subcategory":"Cafe"}' | jq
```

## Errors

```json
{ "error": "validation_error", "message": "Request validation failed",
  "details": [{ "path": "limit", "message": "Too small: expected number to be >=1" }] }
```

| Status | Meaning |
|---|---|
| `400` | Invalid JSON / validation / date range |
| `401` | Missing or invalid bearer token |
| `403` | Missing scope (`insufficient_scope`) |
| `404` | Entity not found |
| `409` | Duplicate transaction / not recoverable |
| `429` | Per-principal rate limit or insights force cooldown |
| `500` | Unexpected server error |

## Deliberately not exposed

- Gmail credentials, raw email fetch, the email pipeline, category
  destructive operations, ignored purge-now, and seeding.
- `email_message_id` and `snapshot` are never serialized.
