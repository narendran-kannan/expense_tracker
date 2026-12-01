import {
  softDeleteInputSchema,
  updateTransactionInputSchema,
} from "@/lib/agent/schemas";
import {
  parseBody,
  parseQuery,
  readRoute,
  writeRoute,
} from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async ({ params }) =>
  service.getTransaction(params.id)
);

export const PATCH = writeRoute(async ({ request, params }) =>
  service.updateTransaction(
    params.id,
    await parseBody(request, updateTransactionInputSchema)
  )
);

export const DELETE = writeRoute(async ({ request, params }) => {
  const query = parseQuery(request, softDeleteInputSchema.omit({ id: true }));
  const deleted = await service.softDeleteTransaction(params.id, {
    matchFingerprint: query.match_fingerprint,
  });
  return { deleted, soft_deleted: true };
});
