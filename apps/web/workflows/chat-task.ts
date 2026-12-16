import { createHook, getWorkflowMetadata, sleep } from "workflow";
import type { TaskStep } from "../lib/chat-runs/dispatch";
// Import-free, so the Workflow bundle can load it.
import {
  stepFailureDelay,
  TASK_SLEEP_CAP_MS,
} from "../lib/chat-runs/schedule-policy";
import type { Dispatch, WorkerIdentity } from "../lib/chat-runs/types";

export { TASK_SLEEP_CAP_MS };

/** Opaque and deterministic per dispatch generation. A rotated key gets a new
 * token, so a fenced run can never receive the next generation's wakes. */
export function taskHookToken({ id, dispatchKey }: Dispatch) {
  return `signloop-chat-task:v1:${id}:${dispatchKey}`;
}
export const TASK_WAKE = "wake";
export type TaskWake = typeof TASK_WAKE;

// The worker's longest wait is TASK_SLEEP_CAP_MS (60 minutes), so a 24-hour owner
// wait costs about 25 iterations. A long run hands its generation to a fresh
// Workflow run before its event log grows large, at most a few times before
// recovery takes over.
export const TASK_MAX_ITERATIONS = 250;
export const TASK_HANDOFF_ATTEMPTS = 20;
export const TASK_MAX_HANDOFFS = 6;

// Steps load the database and model code lazily. The Workflow bundle never
// includes them, and dispatch.ts can import this file without an import cycle.
// Inputs and outputs are opaque IDs and small enums. Nothing here throws.
async function advanceStep(
  worker: WorkerIdentity,
  bind: boolean,
): Promise<TaskStep> {
  "use step";
  try {
    const { advanceOnce } = await import("../lib/chat-runs/dispatch");
    return await advanceOnce(worker, bind);
  } catch {
    return { state: "failed" };
  }
}
advanceStep.maxRetries = 0;

async function handoffStep(
  worker: WorkerIdentity,
  handoffs: number,
): Promise<boolean> {
  "use step";
  try {
    const { handoffTask } = await import("../lib/chat-runs/dispatch");
    return await handoffTask(worker, handoffs);
  } catch {
    return false;
  }
}
handoffStep.maxRetries = 0;

/** Schedules one dispatch generation. PostgreSQL is authoritative: every step
 * proves this run still holds the generation, and every exit leaves recovery
 * to the outbox. The return value carries no task data. */
export async function chatTask(dispatch: Dispatch, handoffs = 0) {
  "use workflow";
  const worker: WorkerIdentity = {
    id: dispatch.id,
    dispatchKey: dispatch.dispatchKey,
    workflowId: getWorkflowMetadata().workflowRunId,
  };
  // The start Hook. Keep it open for the whole run: disposing it would release
  // the token and its retention while this generation is still active.
  const hook = createHook<TaskWake>({ token: taskHookToken(dispatch) });
  // One outstanding receiver, raced on every wait, so a wake that arrives
  // during a step is still seen by the next wait.
  let woken = hook.then(() => true as const);
  let bind = true;
  let failures = 0;
  for (let i = 0; ; i++) {
    if (i >= TASK_MAX_ITERATIONS) {
      if (handoffs < TASK_MAX_HANDOFFS && (await handoffStep(worker, handoffs)))
        return { ended: "handoff" as const };
      if (
        handoffs >= TASK_MAX_HANDOFFS ||
        i >= TASK_MAX_ITERATIONS + TASK_HANDOFF_ATTEMPTS
      )
        return { ended: "released" as const };
    }
    const next = await advanceStep(worker, bind);
    if (next.state === "done") return { ended: "done" as const };
    if (next.state === "failed") {
      // 5, 30 and 120 s with up to 20 % jitter, together longer than a worker lease, so a lost
      // attempt has expired before the last try. Math.random is seeded per Workflow run.
      const delay = stepFailureDelay(failures++, Math.random);
      if (delay === undefined) return { ended: "released" as const };
      await sleep(delay);
      continue;
    }
    bind = false;
    failures = 0;
    if (next.state === "advance") continue;
    const delayMs = Math.max(500, Math.min(TASK_SLEEP_CAP_MS, next.delayMs));
    const wake = await Promise.race([
      woken,
      sleep(delayMs).then(() => false as const),
    ]);
    if (wake) woken = hook.then(() => true as const);
  }
}
