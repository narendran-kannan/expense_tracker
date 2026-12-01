/**
 * REST plumbing for `/api/v1/*`.
 *
 * Every route authenticates with the same short-lived bearer token as the
 * remote MCP endpoint. A browser session cookie is deliberately NOT accepted
 * here: the REST surface is for machines, and its credentials are scoped.
 */
import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { getRemoteAuthConfig, AGENT_SCOPES, type AgentScope } from "./config";
import { AgentError, isAgentError } from "./errors";
import { recordAudit } from "./audit";
import { checkRateLimit } from "./rate-limit";
import { revalidateAgentWrites } from "./revalidate";
import { verifyAccessToken } from "./token";

export interface Principal {
  id: string;
  scopes: AgentScope[];
}

function originOf(request: NextRequest): string {
  return new URL(request.url).origin;
}

function resourceMetadataUrl(request: NextRequest): string {
  return `${originOf(request)}/.well-known/oauth-protected-resource`;
}

function unauthorized(
  request: NextRequest,
  code: string,
  message: string
): AgentError {
  return new AgentError(401, code, message, undefined, {
    "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl(
      request
    )}"`,
  });
}

function insufficientScope(
  request: NextRequest,
  scope: AgentScope
): AgentError {
  return new AgentError(
    403,
    "insufficient_scope",
    `This token is missing the ${scope} scope`,
    { required_scope: scope },
    {
      "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl(
        request
      )}"`,
    }
  );
}

/**
 * Authenticate a REST request and consume one rate-limit token.
 *
 * Throws `AgentError` with the correct RFC 6750/9728 challenge headers on
 * failure, so every route answers consistently.
 */
export async function authenticate(
  request: NextRequest,
  requiredScope: AgentScope
): Promise<Principal> {
  const action = `${request.method} ${request.nextUrl.pathname}`;
  const header = request.headers.get("authorization");
  if (!header || !header.toLowerCase().startsWith("bearer ")) {
    recordAudit({
      principal: "unauthenticated",
      action,
      outcome: "denied",
      status: 401,
      detail: "missing_bearer",
    });
    throw unauthorized(
      request,
      "unauthorized",
      "Provide an Authorization: Bearer <token> header"
    );
  }

  const token = header.slice(7).trim();
  if (!token) {
    recordAudit({
      principal: "unauthenticated",
      action,
      outcome: "denied",
      status: 401,
      detail: "empty_token",
    });
    throw unauthorized(request, "invalid_token", "Empty bearer token");
  }

  const config = getRemoteAuthConfig(originOf(request));
  let auth;
  try {
    auth = verifyAccessToken(token, config.resourceUri);
  } catch (error) {
    recordAudit({
      principal: "unauthenticated",
      action,
      outcome: "denied",
      status: 401,
      detail: error instanceof Error ? error.message : "invalid_token",
    });
    throw unauthorized(
      request,
      "invalid_token",
      error instanceof Error ? error.message : "Invalid bearer token"
    );
  }

  const limit = checkRateLimit(`rest:${auth.clientId}`);
  if (!limit.allowed) {
    recordAudit({
      principal: auth.clientId,
      action,
      outcome: "denied",
      status: 429,
      detail: "rate_limited",
    });
    throw new AgentError(
      429,
      "rate_limited",
      "Too many requests for this principal",
      { retry_after_seconds: limit.retryAfterSeconds },
      { "Retry-After": String(limit.retryAfterSeconds) }
    );
  }

  if (!auth.scopes.includes(requiredScope)) {
    recordAudit({
      principal: auth.clientId,
      action,
      outcome: "denied",
      status: 403,
      detail: "insufficient_scope",
    });
    throw insufficientScope(request, requiredScope);
  }

  return { id: auth.clientId, scopes: auth.scopes as AgentScope[] };
}

export function agentErrorResponse(error: unknown): NextResponse {
  if (isAgentError(error)) {
    return NextResponse.json(
      { error: error.code, message: error.message, details: error.details },
      { status: error.status, headers: error.headers }
    );
  }

  console.error("Agent REST error:", error);
  return NextResponse.json(
    { error: "internal_error", message: "Internal server error" },
    { status: 500 }
  );
}

function validationError(error: z.ZodError): AgentError {
  return new AgentError(
    400,
    "validation_error",
    "Request validation failed",
    error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }))
  );
}

export function parseQuery<T extends z.ZodType>(
  request: NextRequest,
  schema: T
): z.infer<T> {
  const raw = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw validationError(parsed.error);
  return parsed.data;
}

export async function parseBody<T extends z.ZodType>(
  request: NextRequest,
  schema: T
): Promise<z.infer<T>> {
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    throw new AgentError(
      400,
      "invalid_json",
      "Request body must be valid JSON"
    );
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw validationError(parsed.error);
  return parsed.data;
}

export interface RouteContext {
  params: Promise<Record<string, string>>;
}

export interface AgentRouteArgs {
  request: NextRequest;
  principal: Principal;
  params: Record<string, string>;
}

type AgentHandler = (args: AgentRouteArgs) => Promise<unknown>;

/**
 * Wrap a route handler with bearer auth + error mapping.
 *
 * The handler may return a `Response` (for custom status codes) or any JSON
 * value, which is serialized with a 200.
 */
export function agentRoute(scope: AgentScope, handler: AgentHandler) {
  return async (
    request: NextRequest,
    context?: RouteContext
  ): Promise<Response> => {
    const isWrite = request.method !== "GET" && request.method !== "HEAD";
    const action = `${request.method} ${request.nextUrl.pathname}`;
    let principal: Principal | undefined;

    try {
      principal = await authenticate(request, scope);
      const params = context ? await context.params : {};
      const result = await handler({ request, principal, params });

      if (isWrite) {
        await revalidateAgentWrites();
        recordAudit({ principal: principal.id, action, outcome: "ok" });
      }

      if (result instanceof Response) return result;
      return NextResponse.json(result, {
        status: request.method === "POST" ? 201 : 200,
      });
    } catch (error) {
      if (
        isWrite &&
        principal &&
        !(isAgentError(error) && [401, 403, 429].includes(error.status))
      ) {
        recordAudit({
          principal: principal.id,
          action,
          outcome: "error",
          status: isAgentError(error) ? error.status : 500,
          detail: isAgentError(error) ? error.code : undefined,
        });
      }
      return agentErrorResponse(error);
    }
  };
}

export const readRoute = (handler: AgentHandler) =>
  agentRoute(AGENT_SCOPES.READ, handler);

export const writeRoute = (handler: AgentHandler) =>
  agentRoute(AGENT_SCOPES.WRITE, handler);
