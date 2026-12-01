/**
 * Best-effort Next.js cache revalidation after an agent write.
 *
 * REST/MCP writes can be served from a route handler (where `revalidatePath`
 * works) or from the stdio server (a plain Node process with no request store).
 * The import is dynamic and failures are swallowed so the write itself still
 * succeeds.
 */
const PATHS = [
  "/",
  "/analytics",
  "/categories",
  "/recoverables",
  "/emis",
  "/tracked",
  "/ignored",
];

let warned = false;

export async function revalidateAgentWrites(): Promise<void> {
  try {
    const { revalidatePath } = await import("next/cache");
    for (const path of PATHS) revalidatePath(path);
  } catch (error) {
    if (!warned) {
      warned = true;
      console.error(
        "Skipping UI revalidation outside a Next request context:",
        error instanceof Error ? error.message : error
      );
    }
  }
}

/** Test seam. */
export function resetRevalidationWarning() {
  warned = false;
}
