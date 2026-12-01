/**
 * Errors raised by the agent service layer.
 *
 * Routes and MCP tools translate these into HTTP status codes / tool errors.
 * Keeping them typed (instead of throwing strings) is what lets every surface
 * answer a bad agent request with a predictable 400/403/404/409.
 */
export class AgentError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    headers?: Record<string, string>
  ) {
    super(message);
    this.name = "AgentError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export function notFound(what: string): AgentError {
  return new AgentError(404, "not_found", `${what} not found`);
}

export function badRequest(code: string, message: string, details?: unknown) {
  return new AgentError(400, code, message, details);
}

export function conflict(code: string, message: string, details?: unknown) {
  return new AgentError(409, code, message, details);
}

export function forbidden(message: string): AgentError {
  return new AgentError(403, "forbidden", message);
}

export function isAgentError(error: unknown): error is AgentError {
  return error instanceof AgentError;
}
