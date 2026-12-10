import { auth, signOut } from "@/lib/auth";
import { redirect } from "next/navigation";
import {
  getFixConfigAction,
  getFixRunsAction,
  getPendingFixProposalsAction,
} from "@/app/actions";
import { Button } from "@/components/ui/button";
import { NavBar } from "@/components/nav-bar";
import { FixRunner } from "@/components/fix-runner";

export const dynamic = "force-dynamic";

export default async function FixPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const [config, proposals, runs] = await Promise.all([
    getFixConfigAction(),
    getPendingFixProposalsAction(),
    getFixRunsAction(),
  ]);

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-2 px-4 py-3 sm:px-6 sm:py-4">
          <div className="flex items-center gap-2 sm:gap-6">
            <NavBar />
            <h1 className="text-lg font-bold sm:text-xl md:hidden">
              Expense Tracker
            </h1>
          </div>
          <form
            action={async () => {
              "use server";
              await signOut({ redirectTo: "/login" });
            }}
          >
            <Button variant="outline" size="sm" type="submit">
              <span className="hidden sm:inline">Sign Out</span>
              <span className="sm:hidden">Exit</span>
            </Button>
          </form>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        <div className="space-y-1">
          <h1 className="text-xl font-bold">Monthly Fix</h1>
          <p className="text-sm text-muted-foreground">
            Automatically clean up this month&apos;s expenses — fix
            mis-categorized merchants and remove redundant duplicate emails —
            using the rules you&apos;ve taught it plus an AI pass. Every applied
            change is soft-deletable and recorded in the{" "}
            <a href="/audit" className="underline">
              audit log
            </a>
            .
          </p>
        </div>

        <FixRunner
          config={config}
          proposals={proposals as never[]}
          runs={runs as never[]}
        />
      </main>
    </div>
  );
}
