import { sql } from "@vercel/postgres";
import { resumeHook, start } from "workflow/api";
import { HookNotFoundError } from "workflow/errors";
import { ensureSchema } from "@/lib/server-db";
import {
  chatTask,
  taskHookToken,
  TASK_SLEEP_CAP_MS,
  TASK_WAKE,
  type TaskWake,
} from "@/workflows/chat-task";
import { claimDispatches, confirmDispatch, type DispatchClaim } from "./store";
import type { Dispatch, WorkerIdentity } from "./types";
import { confirmWorkflowStart } from "./workflow-start";

/** The only values a step returns to the scheduler. */
export type TaskStep =
  | { state: "done" }
  | { state: "advance" }
  | { state: "sleep"; delayMs: number }
  | { state: "failed" };

/** A started generation's token stays unavailable for this long, so a delayed
 * duplicate start finds the owner instead of becoming a second scheduler. */
export const TASK_START_RETENTION = "4h";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);

/** Errors may carry SQL, provider or Workflow details. Report only the stage. */
function report(stage: string) {
  console.error(`Chat task dispatch: ${stage} failed.`);
}

/** Start or rejoin the Workflow run that owns this claim. The dispatcher and
 * the run's first step both bind it; a binding that lost a fence is harmless. */
async function launch(
  claim: DispatchClaim,
  handoffs: number,
): Promise<boolean> {
  if (claim.terminal) {
    // A scheduler outage must not strand Stop, an expired deadline or a
    // 24-hour owner wait. The dispatcher can settle without starting any work.
    try {
      const { settleAbandonedTask } = await import("./worker");
      const next = await settleAbandonedTask(claim);
      if (next?.nextId) await dispatchTask(next.nextId);
    } catch {
      report("settlement");
    }
    return false;
  }
  const token = taskHookToken(claim);
  try {
    const { runId } = await confirmWorkflowStart(token, () =>
      start(chatTask, [claim, handoffs], {
        hook: { token, minRetention: TASK_START_RETENTION },
      }),
    );
    await confirmDispatch({ ...claim, workflowId: runId });
    return true;
  } catch {
    // The claim keeps its key until delivery_until passes. A later claim
    // retries with the same token and finds any run that was admitted.
    report("start");
    return false;
  }
}

/** Starts a scheduler for a run whose outbox entry is due. The caller has
 * authorized the owner, or is a trusted step or the recovery sweep. Never throws. */
export async function dispatchTask(id: string): Promise<boolean> {
  if (!isId(id)) return false;
  let claim: Dispatch | undefined;
  try {
    [claim] = await claimDispatches(id, 1);
  } catch {
    report("claim");
    return false;
  }
  return claim ? launch(claim, 0) : false;
}

export type WakeResult = "woken" | "dispatched" | "pending" | "idle";
/** Wakes the current generation after a committed owner command. The command
 * stays in PostgreSQL, so a lost wake only delays it until recover_at. The
 * caller has authorized the owner. Never throws. */
export async function wakeTask(id: string): Promise<WakeResult> {
  if (!isId(id)) return "idle";
  let row:
    | { dispatchKey: string; workflowId: string | null; stopping?: boolean }
    | undefined;
  try {
    await ensureSchema();
    ({
      rows: [row],
    } = await sql.query<{
      dispatchKey: string;
      workflowId: string | null;
      stopping: boolean;
    }>(
      `SELECT dispatch_key AS "dispatchKey", workflow_id AS "workflowId",
        status='stopping' AND (lease_until IS NULL OR lease_until<=clock_timestamp()) AS stopping FROM chat_runs
       WHERE id=$1 AND completed_at IS NULL AND status<>'queued' AND runtime_version IN (1,2,3)`,
      [id],
    ));
  } catch {
    report("wake lookup");
    return "pending";
  }
  if (!row) return "idle";
  if (row.stopping) {
    await dispatchTask(id);
    return "pending";
  }
  if (!row.workflowId)
    return (await dispatchTask(id)) ? "dispatched" : "pending";
  try {
    await resumeHook<TaskWake>(
      taskHookToken({ id, dispatchKey: row.dispatchKey }),
      TASK_WAKE,
    );
    return "woken";
  } catch (error) {
    if (!HookNotFoundError.is(error)) {
      report("wake");
      return "pending";
    }
  }
  // Nothing holds the start Hook, so the bound run has ended without settling.
  // Make its outbox entry due now. The claim still waits for any live lease
  // and rotates the key, fencing that run if it were somehow still alive.
  try {
    await sql.query(
      `UPDATE chat_runs SET recover_at=least(recover_at,clock_timestamp())
       WHERE id=$1 AND dispatch_key=$2 AND workflow_id=$3 AND completed_at IS NULL`,
      [id, row.dispatchKey, row.workflowId],
    );
  } catch {
    report("wake recovery");
    return "pending";
  }
  return (await dispatchTask(id)) ? "dispatched" : "pending";
}

/** One scheduler step: bind the generation once, then exactly one advanceTask. */
export async function advanceOnce(
  worker: WorkerIdentity,
  bind: boolean,
): Promise<TaskStep> {
  if (!isId(worker.id) || !isId(worker.dispatchKey) || !worker.workflowId)
    return { state: "done" };
  try {
    if (bind && !(await confirmDispatch(worker))) return { state: "done" };
    const { advanceTask } = await import("./worker");
    const next = await advanceTask(worker);
    switch (next.state) {
      case "done":
        // settleRun made the queued turn due. A failed start is recovered by the sweep.
        if (isId(next.nextId)) await dispatchTask(next.nextId);
        return { state: "done" };
      case "advance":
        return { state: "advance" };
      case "sleep":
        return Number.isFinite(next.delayMs)
          ? {
              state: "sleep",
              delayMs: Math.max(
                500,
                Math.min(TASK_SLEEP_CAP_MS, Math.ceil(next.delayMs)),
              ),
            }
          : { state: "failed" };
      default:
        return { state: "failed" };
    }
  } catch {
    report("step");
    return { state: "failed" };
  }
}

/** Transfers this run's own generation to a fresh Workflow run. Unlike a
 * recovery claim this also works during an owner wait, which the outbox skips. */
export async function handoffTask(
  worker: WorkerIdentity,
  handoffs: number,
): Promise<boolean> {
  if (!isId(worker.id) || !isId(worker.dispatchKey) || !worker.workflowId)
    return false;
  let claim: Dispatch | undefined;
  try {
    await ensureSchema();
    ({
      rows: [claim],
    } = await sql.query<Dispatch>(
      `UPDATE chat_runs SET dispatch_key=gen_random_uuid(), workflow_id=NULL,
         delivery_attempts=delivery_attempts+1, delivery_until=clock_timestamp()+interval '30 seconds',
         recover_at=clock_timestamp()+interval '30 seconds'
       WHERE id=$1 AND dispatch_key=$2 AND workflow_id=$3 AND completed_at IS NULL
         AND status<>'queued' AND runtime_version IN (1,2,3)
         AND (lease_until IS NULL OR lease_until<=clock_timestamp())
       RETURNING id, dispatch_key AS "dispatchKey"`,
      [worker.id, worker.dispatchKey, worker.workflowId],
    ));
  } catch {
    report("handoff");
    return false;
  }
  if (!claim) return false;
  // This run no longer holds a generation. A failed start is the sweep's to recover.
  await launch(claim, handoffs + 1);
  return true;
}

/** The private recovery sweep: starts every overdue outbox entry and every
 * generation whose scheduler disappeared after its lease expired. */
export async function recoverTasks(limit = 8) {
  let claims: Dispatch[];
  try {
    claims = await claimDispatches(undefined, limit);
  } catch {
    report("recovery claim");
    return { claimed: 0, started: 0, failed: true };
  }
  const [started, cleaned] = await Promise.all([
    Promise.all(claims.map((claim) => launch(claim, 0))),
    import("./compute/cleanup")
      .then(({ reclaimSandboxes }) => reclaimSandboxes())
      .then(() => true)
      .catch(() => {
        report("sandbox cleanup");
        return false;
      }),
  ]);
  return {
    claimed: claims.length,
    started: started.filter(Boolean).length,
    failed: !cleaned,
  };
}
