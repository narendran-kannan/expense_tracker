import { budgetStatusInputSchema } from "@/lib/agent/schemas";
import { parseQuery, readRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async ({ request }) =>
  service.getBudgetStatus(parseQuery(request, budgetStatusInputSchema))
);
