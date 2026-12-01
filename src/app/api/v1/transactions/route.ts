import {
  createTransactionInputSchema,
  listTransactionsInputSchema,
} from "@/lib/agent/schemas";
import {
  parseBody,
  parseQuery,
  readRoute,
  writeRoute,
} from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async ({ request }) =>
  service.listTransactions(parseQuery(request, listTransactionsInputSchema))
);

export const POST = writeRoute(async ({ request }) =>
  service.createTransaction(
    await parseBody(request, createTransactionInputSchema)
  )
);
