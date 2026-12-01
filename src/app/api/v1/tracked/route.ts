import { listTransactionsInputSchema } from "@/lib/agent/schemas";
import { parseQuery, readRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

/**
 * Tracked, not counted: transactions in excluded-from-spend categories
 * (savings/investments), plus virtual EMI installments in those categories.
 */
export const GET = readRoute(async ({ request }) =>
  service.getTracked(parseQuery(request, listTransactionsInputSchema))
);
