import { recoverableInputSchema } from "@/lib/agent/schemas";
import { parseBody, writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const POST = writeRoute(async ({ request, params }) => {
  const input = await parseBody(request, recoverableInputSchema);
  return service.markRecoverable(params.id, input);
});

export const DELETE = writeRoute(async ({ params }) =>
  service.unmarkRecoverable(params.id)
);
