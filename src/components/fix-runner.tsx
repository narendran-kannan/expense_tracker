"use client";

import { useState, useTransition } from "react";
import {
  applyAllFixProposalsAction,
  applyFixProposalAction,
  getFixConfigAction,
  getFixRunsAction,
  getPendingFixProposalsAction,
  rejectFixProposalAction,
  runMonthlyFixAction,
  setFixApplyModeAction,
  setFixPromptAction,
} from "@/app/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Check,
  Loader2,
  Play,
  Sparkles,
  X,
} from "lucide-react";

interface Proposal {
  id: string;
  run_id: string | null;
  transaction_id: string;
  op: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
  confidence: number | null;
  status: string;
}

interface RunDTO {
  id: string;
  status: string;
  apply_mode: string;
  month: number;
  year: number;
  model: string;
  tx_count: number;
  rule_hits: number;
  model_ops: number;
  applied: number;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

function formatINR(value: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
  });
}

const STATUS_LABELS: Record<string, string> = {
  pending: "Pending",
  applied: "Applied",
  rejected: "Rejected",
  skipped: "Skipped",
};

function statusVariant(
  status: string
): "default" | "secondary" | "destructive" | "outline" {
  if (status === "applied") return "default";
  if (status === "rejected") return "destructive";
  if (status === "skipped") return "outline";
  return "secondary";
}

export function FixRunner({
  config,
  proposals: initialProposals,
  runs: initialRuns,
}: {
  config: { apply_mode: string; prompt: string | null };
  proposals: Proposal[];
  runs: RunDTO[];
}) {
  const [applyMode, setApplyMode] = useState(config.apply_mode);
  const [prompt, setPrompt] = useState(config.prompt ?? "");
  const [proposals, setProposals] = useState<Proposal[]>(initialProposals);
  const [runs, setRuns] = useState<RunDTO[]>(initialRuns);
  const [lastResult, setLastResult] = useState<{
    run: RunDTO;
    proposals: Proposal[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  async function reload() {
    const [cfg, pending, runList] = await Promise.all([
      getFixConfigAction(),
      getPendingFixProposalsAction(),
      getFixRunsAction(),
    ]);
    setApplyMode(cfg.apply_mode);
    setPrompt(cfg.prompt ?? "");
    setProposals(pending as Proposal[]);
    setRuns(runList as RunDTO[]);
  }

  function runFix(dryRun: boolean) {
    setError(null);
    setLastResult(null);
    startTransition(async () => {
      try {
        const result = (await runMonthlyFixAction(dryRun)) as {
          run: RunDTO;
          proposals: Proposal[];
        };
        setLastResult(result);
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Run failed");
      }
    });
  }

  function changeMode(mode: "review" | "auto") {
    setApplyMode(mode);
    startTransition(async () => {
      try {
        await setFixApplyModeAction(mode);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not save mode");
        setApplyMode(mode === "review" ? "auto" : "review");
      }
    });
  }

  function savePrompt() {
    setError(null);
    startTransition(async () => {
      try {
        await setFixPromptAction(prompt.trim() ? prompt : null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not save prompt");
      }
    });
  }

  function approve(id: string) {
    startTransition(async () => {
      try {
        await applyFixProposalAction(id);
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not apply");
      }
    });
  }

  function reject(id: string) {
    startTransition(async () => {
      try {
        await rejectFixProposalAction(id);
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not reject");
      }
    });
  }

  function applyAll() {
    startTransition(async () => {
      try {
        await applyAllFixProposalsAction();
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not apply all");
      }
    });
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Settings</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-medium">Apply automatically</div>
              <p className="text-xs text-muted-foreground">
                {applyMode === "auto"
                  ? "High-confidence fixes are applied immediately and audited."
                  : "Changes are proposed for your review before anything is applied."}
              </p>
            </div>
            <Switch
              checked={applyMode === "auto"}
              onCheckedChange={(checked) =>
                changeMode(checked ? "auto" : "review")
              }
              aria-label="Apply automatically"
            />
          </div>

          <div className="space-y-2">
            <div className="text-sm font-medium">Extra instructions (optional)</div>
            <p className="text-xs text-muted-foreground">
              Optional rules for the AI pass, e.g. &ldquo;Rent to my landlord is
              always Bills &amp; Utilities → Rent&rdquo;. Leave blank for the
              built-in prompt.
            </p>
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. Treat 'RENT * JOHNDOE' as Bills & Utilities → Rent"
              className="min-h-20 text-sm"
              disabled={isPending}
            />
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="outline"
                onClick={savePrompt}
                disabled={isPending}
              >
                Save instructions
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Run now</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => runFix(false)} disabled={isPending}>
              {isPending ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="mr-2 h-4 w-4" />
              )}
              Fix this month
            </Button>
            <Button
              variant="outline"
              onClick={() => runFix(true)}
              disabled={isPending}
            >
              <Play className="mr-2 h-4 w-4" />
              Preview (dry run)
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            In review mode, &ldquo;Fix this month&rdquo; only creates proposals
            below. In auto mode it applies high-confidence changes directly.
          </p>
          {error && (
            <div className="rounded border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
              {error}
            </div>
          )}
        </CardContent>
      </Card>

      {lastResult && (
        <Card>
          <CardHeader>
            <CardTitle>Last run result</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <RunSummary run={lastResult.run} />
            {lastResult.proposals.length > 0 && (
              <ProposalTable
                proposals={lastResult.proposals}
                interactive={false}
              />
            )}
            {lastResult.proposals.length === 0 &&
              lastResult.run.status === "completed" && (
                <p className="text-sm text-muted-foreground">
                  No changes proposed — this month looks clean.
                </p>
              )}
          </CardContent>
        </Card>
      )}

      {proposals.filter((p) => p.status === "pending").length > 0 && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle>
              Pending proposals (
              {proposals.filter((p) => p.status === "pending").length})
            </CardTitle>
            <Button size="sm" onClick={applyAll} disabled={isPending}>
              <Check className="mr-1 h-4 w-4" />
              Apply all
            </Button>
          </CardHeader>
          <CardContent>
            <ProposalTable
              proposals={proposals.filter((p) => p.status === "pending")}
              interactive
              onApprove={approve}
              onReject={reject}
            />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Run history</CardTitle>
        </CardHeader>
        <CardContent>
          {runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No runs yet. Click &ldquo;Preview&rdquo; or &ldquo;Fix this
              month&rdquo; above.
            </p>
          ) : (
            <div className="space-y-2">
              {runs.map((run) => (
                <RunSummary key={run.id} run={run} compact />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function RunSummary({ run, compact }: { run: RunDTO; compact?: boolean }) {
  const when = run.started_at
    ? new Date(run.started_at).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
  return (
    <div className="rounded border bg-muted/30 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={run.status === "failed" ? "destructive" : "secondary"}
        >
          {run.status}
        </Badge>
        <span className="font-medium">
          {run.month}/{run.year}
        </span>
        <span className="text-xs text-muted-foreground">{when}</span>
        <span className="text-xs text-muted-foreground">· {run.apply_mode}</span>
      </div>
      {compact ? (
        <div className="mt-1 text-xs text-muted-foreground">
          {run.tx_count} tx · {run.rule_hits} rule · {run.model_ops} AI ·{" "}
          {run.applied} applied
        </div>
      ) : (
        <div className="mt-2 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          <span>transactions: {run.tx_count}</span>
          <span>rule hits: {run.rule_hits}</span>
          <span>AI ops: {run.model_ops}</span>
          <span>applied: {run.applied}</span>
        </div>
      )}
      {run.error && (
        <div className="mt-1 text-xs text-destructive">{run.error}</div>
      )}
    </div>
  );
}

function ProposalTable({
  proposals,
  interactive,
  onApprove,
  onReject,
}: {
  proposals: Proposal[];
  interactive?: boolean;
  onApprove?: (id: string) => void;
  onReject?: (id: string) => void;
}) {
  return (
    <div className="rounded-lg border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Transaction</TableHead>
            <TableHead>Change</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Conf.</TableHead>
            <TableHead>Status</TableHead>
            {interactive && (
              <TableHead className="text-right">Actions</TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {proposals.map((p) => (
            <TableRow key={p.id}>
              <TableCell>
                <div className="font-medium">
                  {String(p.before?.merchant ?? "—")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {typeof p.before?.amount === "number"
                    ? formatINR(p.before.amount)
                    : "—"}
                  {" · "}
                  {typeof p.before?.date === "string"
                    ? formatDate(p.before.date)
                    : "—"}
                </div>
              </TableCell>
              <TableCell>
                {p.op === "delete" ? (
                  <Badge variant="destructive">Delete</Badge>
                ) : (
                  <div className="text-xs">
                    <div>
                      <span className="line-through text-muted-foreground">
                        {String(p.before?.category ?? "")}
                        {p.before?.subcategory ? ` / ${p.before.subcategory}` : ""}
                      </span>
                    </div>
                    <div className="font-medium text-primary">
                      {String(p.after?.category ?? "")}
                      {p.after?.subcategory ? ` / ${p.after.subcategory}` : ""}
                    </div>
                  </div>
                )}
              </TableCell>
              <TableCell className="max-w-xs whitespace-normal break-words text-xs text-muted-foreground">
                {p.reason}
              </TableCell>
              <TableCell className="text-xs">
                {p.confidence != null ? p.confidence.toFixed(2) : "—"}
              </TableCell>
              <TableCell>
                <Badge variant={statusVariant(p.status)}>
                  {STATUS_LABELS[p.status] ?? p.status}
                </Badge>
              </TableCell>
              {interactive && onApprove && onReject && (
                <TableCell className="text-right">
                  <div className="flex justify-end gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-primary"
                      title="Apply"
                      onClick={() => onApprove(p.id)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-destructive"
                      title="Reject"
                      onClick={() => onReject(p.id)}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                </TableCell>
              )}
            </TableRow>
          ))}
          {proposals.length === 0 && (
            <TableRow>
              <TableCell
                colSpan={interactive ? 6 : 5}
                className="text-center text-sm text-muted-foreground"
              >
                No proposals.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}
