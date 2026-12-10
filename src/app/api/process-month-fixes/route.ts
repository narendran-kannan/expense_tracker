import { NextRequest, NextResponse } from "next/server";
import { runMonthlyFix } from "@/lib/month-fix";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Weekly cron + manual entry point for the monthly auto-fix.
 *
 * `dry_run=true` computes and returns the proposed changes without writing
 * anything to the database or persisting proposals. Without it (the cron
 * default), the run honours the app's `/fix` `apply_mode` setting:
 *   - "review": writes pending proposals for approval in the UI,
 *   - "auto":    applies high-confidence fixes directly and audits them.
 */
export async function GET(request: NextRequest) {
  return handle(request, null);
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  return handle(request, body);
}

async function handle(
  request: NextRequest,
  body: Record<string, unknown> | null
): Promise<NextResponse> {
  const isDev = process.env.NODE_ENV !== "production";
  const authHeader = request.headers.get("authorization");
  const hasSessionCookie = Boolean(
    request.cookies.get("authjs.session-token") ||
      request.cookies.get("__Secure-authjs.session-token")
  );
  const isAuthorized =
    isDev ||
    authHeader === `Bearer ${process.env.CRON_SECRET}` ||
    hasSessionCookie;

  if (!isAuthorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const queryDryRun = request.nextUrl.searchParams.get("dry_run");
  const dryRun =
    queryDryRun === "true" ||
    queryDryRun === "1" ||
    (body != null && body.dry_run === true);

  try {
    const result = await runMonthlyFix({ dryRun });
    return NextResponse.json(result);
  } catch (error) {
    console.error("Monthly fix error:", error);
    return NextResponse.json(
      {
        error: "Failed to run monthly fix",
        details: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
