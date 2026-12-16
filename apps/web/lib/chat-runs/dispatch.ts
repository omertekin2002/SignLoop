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
import { reserveWorkflowUnit } from "./workflow-allowance";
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

/** Every chatTask start. The start Hook keeps its token for
 * TASK_START_RETENTION, even after the run ends, and the World deletes the
 * run's payloads as soon as it ends: PostgreSQL is authoritative and nothing
 * reads a task run's result back. */
export function taskStartOptions(token: string) {
  return {
    hook: { token, minRetention: TASK_START_RETENTION },
    experimental_retention: 0,
  } as const;
}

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
  // A start creates Workflow events, so it takes a unit of today's allowance.
  let reserved: boolean;
  try {
    reserved = await reserveWorkflowUnit();
  } catch {
    report("allowance");
    return false;
  }
  if (!reserved) {
    // Used up: start nothing. The run settles in this process or waits for 00:00 UTC,
    // when the recovery sweep starts it again.
    try {
      const { exhaustClaim } = await import("./worker");
      const next = await exhaustClaim(claim);
      if (next?.nextId) await dispatchTask(next.nextId);
    } catch {
      report("allowance");
    }
    return false;
  }
  const token = taskHookToken(claim);
  try {
    const { runId } = await confirmWorkflowStart(token, () =>
      start(chatTask, [claim, handoffs], taskStartOptions(token)),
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
    // A hook delivery creates Workflow events too. Without a unit the command waits in
    // PostgreSQL for the run's next step, which settles or parks it.
    if (!(await reserveWorkflowUnit())) return "pending";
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
    const { advanceTask, exhaustTask } = await import("./worker");
    // Each step takes a unit of today's allowance. Without one, this step only settles or parks
    // the run, and the Workflow run ends.
    const next = (await reserveWorkflowUnit())
      ? await advanceTask(worker)
      : await exhaustTask(worker);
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

/** Outbox entries claimed per query. */
const RECOVERY_BATCH = 8;

/** How much one recovery call may do, measured from its start. */
export type RecoveryBudget = {
  /** The most outbox entries the call claims, RECOVERY_BATCH at a time. */
  maxRuns: number;
  /** No batch is claimed once this many milliseconds have passed. */
  claimMs: number;
  /** The call returns after at most this many milliseconds, even while a
   * start is still in flight. */
  returnMs: number;
};

/** The private recovery sweep: starts every overdue outbox entry and every
 * generation whose scheduler disappeared after its lease expired, in batches
 * until none is due or the budget ends. Concurrent sweeps claim disjoint
 * entries (SKIP LOCKED, then delivery_until), and an entry left unconfirmed at
 * the deadline keeps its generation key, so a later claim finds any run that
 * was admitted. Returns counts only and never throws. */
export async function recoverTasks(
  budget: RecoveryBudget = {
    maxRuns: RECOVERY_BATCH,
    claimMs: 20_000,
    returnMs: 40_000,
  },
) {
  const begun = Date.now();
  const counts = { claimed: 0, started: 0, failed: false };
  // Cleared when the call returns: no batch is claimed or launched after that.
  let open = true;
  const sweep = async () => {
    const cleaned = import("./compute/cleanup")
      .then(({ reclaimSandboxes }) => reclaimSandboxes())
      .then(() => true)
      .catch(() => {
        report("sandbox cleanup");
        return false;
      });
    while (
      counts.claimed < budget.maxRuns &&
      Date.now() - begun < budget.claimMs
    ) {
      const limit = Math.min(RECOVERY_BATCH, budget.maxRuns - counts.claimed);
      let claims: DispatchClaim[];
      try {
        claims = await claimDispatches(undefined, limit);
      } catch {
        report("recovery claim");
        counts.failed = true;
        break;
      }
      // Claimed after the call returned: start nothing. Each keeps its key,
      // and a later claim retries it once delivery_until passes.
      if (!open) return;
      counts.claimed += claims.length;
      await Promise.all(
        claims.map(async (claim) => {
          if (await launch(claim, 0)) counts.started++;
        }),
      );
      if (!open || claims.length < limit) break;
    }
    if (!(await cleaned)) counts.failed = true;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    sweep().then(
      () => true,
      () => {
        report("recovery");
        counts.failed = true;
        return true;
      },
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(
        () => resolve(false),
        Math.max(0, begun + budget.returnMs - Date.now()),
      );
    }),
  ]);
  clearTimeout(timer);
  open = false;
  if (!finished) {
    console.error("Chat task dispatch: recovery reached its deadline.");
    counts.failed = true;
  }
  return { ...counts };
}
