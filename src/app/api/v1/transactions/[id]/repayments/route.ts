import { repaymentInputSchema } from "@/lib/agent/schemas";
import { parseBody, writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const POST = writeRoute(async ({ request, params }) => {
  const input = await parseBody(
    request,
    repaymentInputSchema.omit({ transaction_id: true })
  );
  return service.addRepayment(params.id, input);
});
