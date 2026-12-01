/**
 * Access-token issue/verify for the agent surfaces.
 *
 * The app is its own OAuth 2.1 authorization server for machine-to-machine
 * access: the owner pre-registers one client id/secret in env and exchanges it
 * for a short-lived HS256 JWT via the `client_credentials` grant. There is no
 * dynamic client registration, no refresh token, and no token passthrough.
 *
 * HS256 is implemented with `node:crypto` on purpose — no extra JWT dependency,
 * and the only algorithms we ever accept are explicitly allow-listed.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { OAuthError, OAuthErrorCode, type AuthInfo } from "@modelcontextprotocol/server";
import {
  ALL_AGENT_SCOPES,
  getRemoteAuthConfig,
  getTokenSecret,
  getTokenTtlSeconds,
  parseScopeString,
  type AgentScope,
} from "./config";

interface AccessTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64url(input: string): Buffer {
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function sign(data: string, secret: string): string {
  return base64url(createHmac("sha256", secret).update(data).digest());
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Issue a short-lived access token for a pre-registered client. */
export function issueAccessToken(input: {
  clientId: string;
  scopes: AgentScope[];
  resourceUri: string;
  issuer: string;
  ttlSeconds?: number;
  now?: Date;
}): { token: string; claims: AccessTokenClaims; expiresIn: number } {
  const secret = getTokenSecret();
  if (!secret) {
    throw new Error("MCP_TOKEN_SECRET / AUTH_SECRET is not configured");
  }

  const ttl = input.ttlSeconds ?? getTokenTtlSeconds();
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const claims: AccessTokenClaims = {
    iss: input.issuer,
    sub: input.clientId,
    aud: input.resourceUri,
    scope: input.scopes.join(" "),
    iat: issuedAt,
    exp: issuedAt + ttl,
    jti: randomUUID(),
  };

  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  return {
    token: `${signingInput}.${sign(signingInput, secret)}`,
    claims,
    expiresIn: ttl,
  };
}

interface DecodedToken {
  header: Record<string, unknown>;
  claims: AccessTokenClaims;
}

function decodeAndVerifySignature(token: string, now: Date): DecodedToken {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Malformed bearer token");
  }

  const [headerPart, payloadPart, signaturePart] = parts;
  const secret = getTokenSecret();
  if (!secret) {
    throw new OAuthError(
      OAuthErrorCode.InvalidToken,
      "Token verification is not configured"
    );
  }

  let header: Record<string, unknown>;
  let claims: AccessTokenClaims;
  try {
    header = JSON.parse(fromBase64url(headerPart).toString("utf8")) as Record<
      string,
      unknown
    >;
    claims = JSON.parse(
      fromBase64url(payloadPart).toString("utf8")
    ) as AccessTokenClaims;
  } catch {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Malformed bearer token");
  }

  if (header.alg !== "HS256") {
    throw new OAuthError(
      OAuthErrorCode.InvalidToken,
      "Unsupported token algorithm"
    );
  }

  const expected = sign(`${headerPart}.${payloadPart}`, secret);
  if (!safeEqual(expected, signaturePart)) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid token signature");
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token has expired");
  }
  if (typeof claims.iat !== "number" || claims.iat > nowSeconds + 60) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token issued in the future");
  }

  return { header, claims };
}

function normalizeResource(value: string): string {
  const withoutFragment = value.split("#")[0];
  return withoutFragment.endsWith("/")
    ? withoutFragment.slice(0, -1)
    : withoutFragment;
}

/**
 * Verify a bearer token for an MCP resource server, validating the `aud`
 * claim against the canonical resource URI (RFC 8707). Returns the SDK's
 * `AuthInfo` so it can be passed straight through to MCP tool handlers.
 */
export function verifyAccessToken(
  token: string,
  expectedResourceUri?: string,
  now: Date = new Date()
): AuthInfo {
  const { claims } = decodeAndVerifySignature(token, now);

  if (
    expectedResourceUri &&
    normalizeResource(claims.aud) !== normalizeResource(expectedResourceUri)
  ) {
    throw new OAuthError(
      OAuthErrorCode.InvalidToken,
      "Token audience does not match this resource"
    );
  }

  const scopes = parseScopeString(claims.scope);
  if (scopes.length === 0) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, "Token has no scopes");
  }

  return {
    token,
    clientId: claims.sub,
    scopes,
    expiresAt: claims.exp,
    resource: new URL(claims.aud),
    extra: { jti: claims.jti, iss: claims.iss },
  };
}

/** Verify a pre-registered client id/secret pair using timing-safe compares. */
export function verifyClientCredentials(
  clientId: string | null | undefined,
  clientSecret: string | null | undefined,
  origin?: string
): boolean {
  const config = getRemoteAuthConfig(origin);
  if (!config.configured) return false;
  if (!clientId || !clientSecret) return false;
  return (
    safeEqual(clientId, config.clientId) &&
    safeEqual(clientSecret, config.clientSecret)
  );
}

/** Parse/validate a requested scope set; an empty request defaults to read. */
export function resolveRequestedScopes(rawScope: string | null | undefined): {
  scopes: AgentScope[];
  invalid: string[];
} {
  const requested = (rawScope ?? "").trim();
  if (!requested) return { scopes: [ALL_AGENT_SCOPES[0]], invalid: [] };

  const scopes: AgentScope[] = [];
  const invalid: string[] = [];
  for (const token of requested.split(/\s+/)) {
    const parsed = parseScopeString(token);
    if (parsed.length === 1) {
      if (!scopes.includes(parsed[0])) scopes.push(parsed[0]);
    } else {
      invalid.push(token);
    }
  }

  if (scopes.length === 0 && invalid.length === 0) {
    return { scopes: [ALL_AGENT_SCOPES[0]], invalid: [] };
  }
  return { scopes, invalid };
}

/** Decode a Basic auth header into [clientId, clientSecret]. */
export function parseBasicAuth(header: string | null): [string, string] | null {
  if (!header || !header.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx === -1) return null;
    return [decoded.slice(0, idx), decoded.slice(idx + 1)];
  } catch {
    return null;
  }
}
