import { insightsInputSchema } from "@/lib/agent/schemas";
import { parseQuery, readRoute } from "@/lib/agent/http";
import { AgentError } from "@/lib/agent/errors";
import { checkInsightsForceCooldown } from "@/lib/agent/rate-limit";
import * as service from "@/lib/agent/service";

export const GET = readRoute(async ({ request, principal }) => {
  const input = parseQuery(request, insightsInputSchema);

  if (input.force) {
    const cooldown = checkInsightsForceCooldown(`rest:${principal.id}`);
    if (!cooldown.allowed) {
      throw new AgentError(
        429,
        "insights_force_cooldown",
        "Insight regeneration is rate-limited; retry later",
        { retry_after_seconds: cooldown.retryAfterSeconds },
        { "Retry-After": String(cooldown.retryAfterSeconds) }
      );
    }
  }

  return service.getInsights(input);
});
