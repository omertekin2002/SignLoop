import { createHook, getWorkflowMetadata, sleep } from "workflow";
import type { TurnStep } from "../lib/chat-turns/host-background";
// Import-free, so the Workflow bundle can load it.
import { stepFailureDelay } from "../lib/chat-runs/schedule-policy";
import type { Dispatch, WorkerIdentity } from "../lib/chat-runs/types";

/** Opaque, and new for every dispatch, so the run of an earlier one never takes the turn back. */
export function turnHookToken({ id, dispatchKey }: Dispatch) {
  return `signloop-chat-turn:v1:${id}:${dispatchKey}`;
}

/** A turn has at most 40 segments (TURN_LIMITS.segments); this bounds the steps around them too. */
export const TURN_MAX_ITERATIONS = 60;

// Loads the database and model code lazily, so neither is in the Workflow bundle. Its input and
// output are opaque ids and small enums, and it never throws.
async function advanceTurnStep(
  worker: WorkerIdentity,
  bind: boolean,
): Promise<TurnStep> {
  "use step";
  try {
    const { advanceTurn } = await import("../lib/chat-turns/host-background");
    return await advanceTurn(worker, bind);
  } catch {
    return { state: "failed" };
  }
}
advanceTurnStep.maxRetries = 0;

/**
 * Works on one dispatched turn, one segment per step, until the turn ends or waits. It never sleeps
 * through a wait: whatever ends the wait dispatches the turn again. PostgreSQL decides at every step
 * whether this run still has the turn, and whatever ends the run early leaves the turn due.
 */
export async function chatTurn(dispatch: Dispatch) {
  "use workflow";
  const worker: WorkerIdentity = {
    id: dispatch.id,
    dispatchKey: dispatch.dispatchKey,
    workflowId: getWorkflowMetadata().workflowRunId,
  };
  // The start Hook, open for the whole run. Nothing is sent to it: its token is what refuses a
  // second run for the same dispatch.
  createHook<never>({ token: turnHookToken(dispatch) });
  let bind = true;
  let failures = 0;
  for (let i = 0; i < TURN_MAX_ITERATIONS; i++) {
    const next = await advanceTurnStep(worker, bind);
    if (next.state === "done") return { ended: "done" as const };
    if (next.state === "advance") {
      bind = false;
      failures = 0;
      continue;
    }
    if (next.state === "held") {
      await sleep(next.delayMs);
      continue;
    }
    const delay = stepFailureDelay(failures++, Math.random);
    if (delay === undefined) break;
    await sleep(delay);
  }
  return { ended: "released" as const };
}
