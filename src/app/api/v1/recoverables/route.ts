import { readRoute } from "@/lib/agent/http";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async () => service.listRecoverables());
