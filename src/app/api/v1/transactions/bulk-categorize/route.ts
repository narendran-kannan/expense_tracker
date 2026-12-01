import { bulkCategorizeInputSchema } from "@/lib/agent/schemas";
import { parseBody, writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const POST = writeRoute(async ({ request }) => {
  const input = await parseBody(request, bulkCategorizeInputSchema);
  const updated = await service.bulkCategorizeTransactions(input);
  return { updated };
});
