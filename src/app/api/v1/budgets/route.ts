import { setBudgetInputSchema } from "@/lib/agent/schemas";
import { parseBody, readRoute, writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async () => service.listBudgets());

export const PUT = writeRoute(async ({ request }) =>
  service.setBudget(await parseBody(request, setBudgetInputSchema))
);
