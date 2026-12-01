/**
 * Configuration + capability gates for the agent surfaces (REST, stdio MCP,
 * remote MCP).
 *
 * Everything here is env-driven and optional: with no `MCP_*` variables set the
 * app behaves exactly as before. The stdio server additionally refuses to run
 * unless `EXPENSE_MCP_ENABLE=1` is explicitly set, so a stray local invocation
 * cannot accidentally ship data.
 */

export const AGENT_SCOPES = {
  READ: "expense.read",
  WRITE: "expense.write",
} as const;

export type AgentScope = (typeof AGENT_SCOPES)[keyof typeof AGENT_SCOPES];

export const ALL_AGENT_SCOPES: AgentScope[] = [
  AGENT_SCOPES.READ,
  AGENT_SCOPES.WRITE,
];

export function isAgentScope(value: string): value is AgentScope {
  return (ALL_AGENT_SCOPES as string[]).includes(value);
}

function envFlag(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw === "1" || raw.toLowerCase() === "true";
}

function envPositiveNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** Gate for the local stdio server. Must be explicitly enabled. */
export function isStdioMcpEnabled(): boolean {
  return envFlag("EXPENSE_MCP_ENABLE");
}

/** Whether the stdio server registers write tools. */
export function isStdioWriteEnabled(): boolean {
  return envFlag("EXPENSE_MCP_WRITE");
}

/**
 * Secret used to sign/verify agent JWTs. Falls back to AUTH_SECRET so a
 * single-user install does not need a second secret; deployments that expose
 * the remote endpoint should set a dedicated MCP_TOKEN_SECRET.
 */
export function getTokenSecret(): string {
  return process.env.MCP_TOKEN_SECRET ?? process.env.AUTH_SECRET ?? "";
}

/** Access-token lifetime. Default 15 minutes. */
export function getTokenTtlSeconds(): number {
  const raw = Number(process.env.MCP_TOKEN_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return 900;
  return Math.min(Math.trunc(raw), 3600);
}

/** Per-principal request budget. Default 5 req/s. */
export function getRateLimitRps(): number {
  return envPositiveNumber("MCP_RATE_LIMIT_RPS", 5);
}

/** Minutes a cached-insight `force` regeneration must be spaced by. */
export function getInsightsForceCooldownSeconds(): number {
  return envPositiveNumber("MCP_INSIGHTS_FORCE_COOLDOWN_SECONDS", 60);
}

export interface RemoteAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Canonical RFC 8707 resource identifier stamped into `aud`. */
  resourceUri: string;
  configured: boolean;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/**
 * Resolve the remote (HTTP) MCP configuration. `origin` is only used as a
 * fallback resource URI in local/dev setups where MCP_RESOURCE_URI is unset.
 */
export function getRemoteAuthConfig(origin?: string): RemoteAuthConfig {
  const clientId = process.env.MCP_CLIENT_ID ?? "";
  const clientSecret = process.env.MCP_CLIENT_SECRET ?? "";
  const fallbackOrigin = origin ?? "http://localhost:3003";
  const resourceUri = trimTrailingSlash(
    process.env.MCP_RESOURCE_URI ?? `${fallbackOrigin}/api/mcp`
  );

  return {
    clientId,
    clientSecret,
    resourceUri,
    configured: clientId.length > 0 && clientSecret.length > 0,
  };
}

/** Parse a space-delimited OAuth scope string into a deduplicated list. */
export function parseScopeString(scope: string | null | undefined): AgentScope[] {
  if (!scope) return [];
  const seen = new Set<AgentScope>();
  for (const token of scope.split(/\s+/)) {
    if (isAgentScope(token)) seen.add(token);
  }
  return [...seen];
}
