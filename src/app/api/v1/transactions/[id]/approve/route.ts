import { writeRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const POST = writeRoute(async ({ params }) =>
  service.approveTransaction(params.id)
);
