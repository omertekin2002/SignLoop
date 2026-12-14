import { getHookByToken } from "workflow/api";
import { HookConflictError } from "workflow/errors";

/**
 * A timed-out start might have been admitted already. Only trust the owner
 * of the same token. The caller persists this id before acknowledging dispatch.
 * Application state remains authoritative after hook retention expires.
 */
export async function confirmWorkflowStart(
  token: string,
  launch: () => Promise<{ runId: string }>,
): Promise<{ runId: string; duplicate: boolean }> {
  try {
    const { runId } = await launch();
    return { runId, duplicate: false };
  } catch (error) {
    if (HookConflictError.is(error) && error.conflictingRunId)
      return { runId: error.conflictingRunId, duplicate: true };
    const owner = await getHookByToken(token).catch(() => null);
    if (owner) return { runId: owner.runId, duplicate: true };
    throw new Error("Workflow start could not be confirmed.");
  }
}
