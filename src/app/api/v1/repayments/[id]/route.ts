import { updateRepaymentInputSchema } from "@/lib/agent/schemas";
import { parseBody, writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const PATCH = writeRoute(async ({ request, params }) =>
  service.updateRepayment(
    params.id,
    await parseBody(request, updateRepaymentInputSchema)
  )
);

export const DELETE = writeRoute(async ({ params }) =>
  service.deleteRepayment(params.id)
);
