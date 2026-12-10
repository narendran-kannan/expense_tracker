"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface AuditEntry {
  id: string;
  actor_type: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: string;
}

function formatINR(value: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDate(value: string) {
  return new Date(value).toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function actorVariant(actorType: string): "default" | "secondary" | "outline" {
  if (actorType === "system") return "outline";
  if (actorType === "agent") return "secondary";
  return "default";
}

function Change({
  before,
  after,
  action,
}: {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  action: string;
}) {
  const amount = typeof before?.amount === "number" ? before.amount : null;
  const merchant = typeof before?.merchant === "string" ? before.merchant : null;

  if (action === "soft_delete") {
    return (
      <div className="text-xs">
        <span className="font-medium text-destructive">Deleted</span>{" "}
        {merchant ? merchant : "—"}
        {amount != null && (
          <span className="text-muted-foreground"> · {formatINR(amount)}</span>
        )}
      </div>
    );
  }

  const from = `${String(before?.category ?? "")}${
    before?.subcategory ? ` / ${before.subcategory}` : ""
  }`;
  const to = `${String(after?.category ?? "")}${
    after?.subcategory ? ` / ${after.subcategory}` : ""
  }`;

  if (from !== to) {
    return (
      <div className="text-xs">
        <div>
          {merchant ? merchant : "—"}
          {amount != null && (
            <span className="text-muted-foreground"> · {formatINR(amount)}</span>
          )}
        </div>
        <div>
          <span className="line-through text-muted-foreground">
            {from || "—"}
          </span>{" "}
          <span className="text-primary">→ {to || "—"}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="text-xs">
      <span>{merchant ?? "—"}</span>
      <span className="text-muted-foreground">
        {" "}
        {action.replace(/_/g, " ")}
      </span>
    </div>
  );
}

export function AuditList({ logs }: { logs: AuditEntry[] }) {
  const [filter, setFilter] = useState<"all" | "system" | "user" | "agent">(
    "all"
  );

  const filtered =
    filter === "all" ? logs : logs.filter((l) => l.actor_type === filter);

  return (
    <div className="space-y-4">
      <Tabs
        value={filter}
        onValueChange={(value) =>
          setFilter(value as "all" | "system" | "user" | "agent")
        }
      >
        <TabsList>
          <TabsTrigger value="all">All</TabsTrigger>
          <TabsTrigger value="system">Auto-fix</TabsTrigger>
          <TabsTrigger value="user">You</TabsTrigger>
          <TabsTrigger value="agent">Agent/API</TabsTrigger>
        </TabsList>
      </Tabs>

      {filtered.length === 0 ? (
        <div className="rounded-lg border p-8 text-center text-sm text-muted-foreground">
          No audit entries yet. Run the monthly fix or edit a transaction to see
          changes here.
        </div>
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Change</TableHead>
                <TableHead>Target</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((log) => (
                <TableRow key={log.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {formatDate(log.created_at)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    <Badge variant={actorVariant(log.actor_type)}>
                      {log.actor}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Change
                      action={log.action}
                      before={log.before}
                      after={log.after}
                    />
                  </TableCell>
                  <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {log.target_type}
                    {log.target_id ? `:${log.target_id.slice(0, 8)}` : ""}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
