/**
 * Structured audit trail for agent writes and denied requests.
 *
 * A single-user install still benefits from "what did my agent change while I
 * wasn't looking". The sink is stderr (never stdout — that carries JSON-RPC
 * frames for the stdio server), and the payload deliberately contains only a
 * hash of the arguments, never the arguments themselves.
 */
import { createHash } from "node:crypto";

export type AuditOutcome = "ok" | "denied" | "error";

export interface AuditEvent {
  principal: string;
  action: string;
  outcome: AuditOutcome;
  target?: string;
  argsHash?: string;
  resultCount?: number;
  status?: number;
  detail?: string;
}

type AuditSink = (line: string) => void;

let sink: AuditSink = (line) => {
  console.error(line);
};

export function setAuditSink(next: AuditSink) {
  sink = next;
}

export function resetAuditSink() {
  sink = (line) => {
    console.error(line);
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b)
  );
  return `{${entries
    .map(([key, val]) => `${JSON.stringify(key)}:${stableStringify(val)}`)
    .join(",")}}`;
}

/** Short, deterministic hash of tool/route arguments for correlation. */
export function hashArgs(args: unknown): string {
  try {
    return createHash("sha256")
      .update(stableStringify(args))
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "unhashable";
  }
}

export function recordAudit(event: AuditEvent): void {
  sink(
    JSON.stringify({
      event: "agent_audit",
      ts: new Date().toISOString(),
      ...event,
    })
  );
}
