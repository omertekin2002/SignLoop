import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { clip } from "./text";
import { parseChatPlanItems } from "@/lib/chat-plan";
import {
  claimTaskSlot,
  releaseTaskSlot,
  reserveDailyOperation,
} from "./admission";
import {
  reserveUsage,
  settleUsage,
  taskTimePhase,
  TASK_LIMITS,
  type TaskUsage,
} from "./budget";
import { lockRun, milestone, RunError, runTransaction } from "./store";
import {
  saveCapture,
  saveDraft,
  saveProposals,
  type NewCapture,
  type NewDraft,
} from "./artifacts";
import {
  isFinished,
  type RunRow,
  type Lease,
  type RunWork,
  type Proposal,
} from "./types";

export const LEASE_SECONDS = 120;
export const OPERATION_MS = 90_000;
/** Google Calendar read-backs of one uncertain send: recovery, Stop and owner checks. */
export const READBACKS_PER_SEND = 8;
export type Operation = {
  kind:
    | "plan"
    | "decision"
    | "read"
    | "draft"
    | "verify"
    | "review"
    | "reconcile"
    | "effect"
    | "finish";
  amount?: Partial<TaskUsage>;
  actionId?: string;
};
export type StepResult = {
  work: RunWork;
  message: string;
  status?: "working" | "verifying" | "waiting" | "needs_input";
  delayMs?: number;
  usage?: Partial<TaskUsage>;
  failure?: boolean;
  proposals?: Proposal[];
  action?: {
    result: unknown;
    retry?: boolean;
    /** The single dispatch intent is durable, but no matching event was observed. */
    uncertain?: boolean;
    receipt?: unknown;
    sources?: NewCapture[];
    drafts?: NewDraft[];
  };
};

/** Only local effects may supply code to run alongside the atomic checkpoint.
 * This callback can use the open database transaction and must never do I/O
 * outside it. A crash rolls back the claim, mutation, receipt and progress. */
export type StepCommit = (
  db: VercelPoolClient,
  run: RunRow,
) => Promise<StepResult>;

export function assertSameRun(
  row: RunRow,
  ref: {
    version: number;
    goalVersion: number;
    workflowId: string | null;
    dispatchKey: string;
  },
) {
  if (
    isFinished(row.status) ||
    row.status === "queued" ||
    !ref.workflowId ||
    row.workflowId !== ref.workflowId ||
    row.dispatchKey !== ref.dispatchKey ||
    row.version !== ref.version ||
    row.goalVersion !== ref.goalVersion ||
    ![1, 2, 3].includes(row.runtimeVersion)
  )
    throw new RunError("stale");
}

export async function lockedAttempt(db: VercelPoolClient, lease: Lease) {
  const row = await lockRun(db, lease);
  assertSameRun(row, lease);
  if (!row.leaseLive || row.generation !== lease.generation || !row.slot)
    throw new RunError("stale");
  return row;
}

async function retireAttempt(
  db: VercelPoolClient,
  run: RunRow,
  replaceSlot = false,
) {
  if (!run.slot) return;
  // Keep the entire reservation for an attempt whose outcome was lost.
  await db.query(
    `UPDATE chat_run_attempts SET outcome='uncertain',charged=reservation,finished_at=clock_timestamp()
    WHERE run_id=$1 AND generation=$2 AND outcome IS NULL`,
    [run.id, run.generation],
  );
  const retired = await db.query<{ effect: string }>(
    `UPDATE chat_run_actions SET state=CASE WHEN effect IN ('local','external') THEN 'unknown' ELSE 'pending' END,
       receipt_json=CASE WHEN tool IN ('run_code','run_tests') AND receipt_json->>'status'='running'
         THEN receipt_json || '{"status":"interrupted","summary":"The previous job did not return a verified result."}'::jsonb
         ELSE receipt_json END
    WHERE run_id=$1 AND state='executing' RETURNING effect`,
    [run.id],
  );
  // Observers see an interrupted external send become "Outcome unknown" at once.
  if (retired.rows.some((row) => row.effect === "external"))
    await milestone(db, run.id);
  // A replacement must take the global admission lock before touching the old
  // slot. Otherwise pruning in a concurrent short reply can deadlock with us.
  if (!replaceSlot) await releaseTaskSlot(db, run.slot);
}

/** Fence late results. Never acquire a new scheduler generation or reset usage here. */
export async function claimOperation(
  snapshot: RunRow,
  op: Operation,
): Promise<Lease> {
  return runTransaction(async (db) => {
    const row = await lockRun(db, snapshot);
    assertSameRun(row, snapshot);
    if (row.leaseLive || row.generation !== snapshot.generation)
      throw new RunError("stale");
    const phase = taskTimePhase(row.remainingMs, row.input.budgetMinutes);
    const finalizing = op.kind === "finish";
    const waiting = row.status === "paused" || row.status === "needs_input";
    if (waiting && (!finalizing || !row.expiresAt || row.expiresAt > row.asOf))
      throw new RunError("stale");
    if (row.status === "stopping" && !finalizing && op.kind !== "reconcile")
      throw new RunError("stale");
    if (!finalizing && op.kind !== "reconcile") {
      if (
        phase === "expired" ||
        (phase === "delivery" && !["review", "verify"].includes(op.kind))
      )
        throw new RunError("budget");
      if (row.wakeInMs > 0) throw new RunError("stale");
    }
    if (
      !finalizing &&
      (Object.keys(TASK_LIMITS) as (keyof TaskUsage)[]).some(
        (key) => row.usage[key] > TASK_LIMITS[key],
      )
    )
      throw new RunError("budget");
    await retireAttempt(db, row, !finalizing);
    let lastReadback = false;
    const reservation = finalizing ? {} : { ...op.amount, attempts: 1 };
    const usage = reserveUsage(row.usage, reservation);
    if (!usage) throw new RunError("budget");
    if (op.kind === "effect") {
      // Reserve a worker, without claiming the operation or authorizing I/O.
      const pending = await db.query(
        `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND goal_version=$3
          AND effect IN ('local','external') AND state='pending' AND approved=true
          AND approval_json IS NOT NULL AND batch=$4`,
        [row.id, op.actionId, row.goalVersion, row.work.batch],
      );
      if (!pending.rowCount) throw new RunError("unverified");
    } else if (op.kind === "reconcile" && op.actionId) {
      // No change of state authorizes another insert. A crash while checking
      // leaves the original uncertain outcome and stable event id intact.
      // Read-backs sit outside the run's fetch budget, so each send gets a
      // fixed number of them, counting interrupted ones.
      const pending = await db.query<{ checks: number }>(
        `SELECT (SELECT count(*)::integer FROM chat_run_attempts
            WHERE run_id=$1 AND action_id=$2 AND operation='reconcile') AS checks
          FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND state='unknown'
          AND approved AND effect='external' AND tool='send_invitation'
          AND receipt_json->>'kind'='calendar-v1'`,[row.id,op.actionId]);
      if (row.runtimeVersion!==3 || !pending.rowCount) throw new RunError("unverified");
      if (pending.rows[0]!.checks >= READBACKS_PER_SEND) throw new RunError("budget");
      lastReadback = pending.rows[0]!.checks + 1 >= READBACKS_PER_SEND;
    } else if (op.actionId) {
      const { rowCount } = await db.query(
        `UPDATE chat_run_actions SET state='executing',updated_at=clock_timestamp()
        WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND state='pending' AND effect=$4
          AND effect IN ('read','draft')`,
        [row.id, op.actionId, row.goalVersion, op.kind],
      );
      if (!rowCount) throw new RunError("stale");
    }
    // Reuse the expired holder's token. The attempt generation fences old writes.
    // claim_chat_slot prunes or renews the row under the admission lock.
    const token = (!finalizing && row.slot) || randomUUID();
    const generation = row.generation + 1;
    await db.query(
      `UPDATE chat_runs SET usage_json=$2,lease_generation=$3,slot_token=$4,
      lease_until=clock_timestamp()+$5::integer*interval '1 second',recover_at=clock_timestamp()+interval '3 minutes'
      WHERE id=$1`,
      [row.id, JSON.stringify(usage), generation, token, LEASE_SECONDS],
    );
    await db.query(
      `INSERT INTO chat_run_attempts(run_id,generation,action_id,operation,reservation)
     VALUES($1,$2,$3,$4,$5)`,
      [
        row.id,
        generation,
        op.actionId ?? null,
        op.kind,
        JSON.stringify(reservation),
      ],
    );
    // No slot is needed to publish a previously checked result, cancel or report a hard limit.
    if (
      !finalizing &&
      !(await claimTaskSlot(db, row.userId, token, LEASE_SECONDS))
    )
      throw new RunError("capacity");
    if (!finalizing && !(await reserveDailyOperation(db, row.userId))) {
      const now = new Date(row.asOf);
      const midnight = new Date(now);
      midnight.setUTCHours(24, 0, 0, 0);
      throw new RunError(
        midnight.getTime() - now.getTime() < row.remainingMs
          ? "capacity"
          : "budget",
      );
    }
    return {
      id: row.id,
      userId: row.userId,
      threadId: row.threadId,
      version: row.version,
      goalVersion: row.goalVersion,
      generation,
      workflowId: row.workflowId!,
      dispatchKey: row.dispatchKey,
      operation: op.kind,
      actionId: op.actionId,
      ...(lastReadback ? { lastReadback } : {}),
    };
  });
}

/** Used immediately before dispatch and by the abort watcher during slow external operations. */
export async function isAttemptCurrent(lease: Lease): Promise<boolean> {
  await ensureSchema();
  const result = await sql.query(
    `SELECT 1 FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
    WHERE r.id=$1 AND t.user_id=$2 AND r.thread_id=$3 AND r.state_version=$4 AND r.lease_generation=$5
      AND r.workflow_id=$6 AND r.dispatch_key=$7 AND r.lease_until>clock_timestamp() AND r.completed_at IS NULL
      AND r.status NOT IN ('paused','stopping','needs_input') AND r.deadline_at>clock_timestamp()`,
    [
      lease.id,
      lease.userId,
      lease.threadId,
      lease.version,
      lease.generation,
      lease.workflowId,
      lease.dispatchKey,
    ],
  );
  return Boolean(result.rowCount);
}

/** A command invalidates a running call. The old holder can surrender its own capacity
 * and mark the attempt uncertain, never save output or release another holder's slot. */
export async function surrenderAttempt(lease: Lease) {
  return runTransaction(async (db) => {
    const row = await lockRun(db, lease);
    if (
      row.generation !== lease.generation ||
      !row.leaseLive ||
      !row.slot ||
      row.workflowId !== lease.workflowId
    )
      return;
    await retireAttempt(db, row);
    await db.query(
      "UPDATE chat_runs SET lease_until=NULL,slot_token=NULL WHERE id=$1",
      [row.id],
    );
  });
}

/** A busy account has no operation lease. Record one visible wait and extend
 * recovery only for the registered scheduler, without reserving or charging. */
export async function deferCapacity(snapshot: RunRow, delayMs: number) {
  return runTransaction(async (db) => {
    const row = await lockRun(db, snapshot);
    assertSameRun(row, snapshot);
    if (
      row.leaseLive ||
      row.generation !== snapshot.generation ||
      row.expiresAt ||
      row.status === "stopping"
    )
      throw new RunError("stale");
    const message = "Waiting for a background slot";
    const changed = row.status !== "waiting" || row.message !== message;
    await db.query(
      `UPDATE chat_runs SET status='waiting',last_message=$2,state_version=state_version+$3::integer,
        next_wake_at=clock_timestamp()+$4::integer*interval '1 millisecond',
        recover_at=clock_timestamp()+$4::integer*interval '1 millisecond'+interval '3 minutes' WHERE id=$1`,
      [
        row.id,
        message,
        changed ? 1 : 0,
        Math.max(500, Math.min(90_000, delayMs)),
      ],
    );
    if (changed) await milestone(db, row.id);
  });
}

export async function completeAttempt(
  db: VercelPoolClient,
  run: RunRow,
  actual: Partial<TaskUsage>,
  failed = false,
) {
  const { rows } = await db.query<{ reservation: Partial<TaskUsage> }>(
    "SELECT reservation FROM chat_run_attempts WHERE run_id=$1 AND generation=$2 AND outcome IS NULL",
    [run.id, run.generation],
  );
  if (!rows[0]) throw new RunError("stale");
  const { reservation } = rows[0];
  const usage = settleUsage(run.usage, reservation, actual);
  await db.query(
    `UPDATE chat_run_attempts SET finished_at=clock_timestamp(),outcome=$3,charged=$4
    WHERE run_id=$1 AND generation=$2`,
    [
      run.id,
      run.generation,
      failed ? "failed" : "saved",
      JSON.stringify({ ...reservation, ...actual }),
    ],
  );
  await releaseTaskSlot(db, run.slot!);
  return usage;
}

/** Persist all results, budget reconciliation, checkpoint and visible progress in one commit. */
export async function saveStep(lease: Lease, step: StepResult | StepCommit) {
  return runTransaction(async (db) => {
    const run = await lockedAttempt(db, lease);
    const local = typeof step === "function";
    if (local && (lease.operation !== "effect" || !lease.actionId))
      throw new RunError("invalid");
    const result = local ? await step(db, run) : step;
    if (
      lease.operation === "finish" ||
      Boolean(result.action) !== Boolean(lease.actionId)
    )
      throw new RunError("invalid");
    const { work } = result;
    if (JSON.stringify(work.amendments) !== JSON.stringify(run.work.amendments))
      throw new RunError("invalid");
    if (result.proposals) {
      if (
        run.status === "stopping" ||
        lease.operation !== "decision" ||
        work.batch !== lease.generation ||
        work.next !== "act"
      )
        throw new RunError("invalid");
      await saveProposals(db, run, result.proposals);
    }
    let bytes = 0;
    if (lease.actionId && result.action) {
      const {
        result: output,
        receipt,
        sources = [],
        drafts = [],
      } = result.action;
      if (
        (result.action.uncertain && (!result.failure || !run.input.calendar || !["effect","reconcile"].includes(lease.operation))) ||
        (result.action.retry &&
          (lease.operation !== "read" ||
            !result.failure ||
            !result.delayMs ||
            result.status !== "waiting" ||
            work.next !== "act" ||
            !work.readRetries ||
            work.readRetries > 2 ||
            work.readRetries !== (run.work.readRetries ?? 0) + 1)) ||
        (drafts.length && lease.operation !== "draft") ||
        (sources.length && lease.operation !== "read")
      )
        throw new RunError("invalid");
      if (
        receipt &&
        typeof receipt === "object" &&
        "kind" in receipt &&
        (receipt.kind === "compute-v1" || receipt.kind === "contract-v1" || receipt.kind === "calendar-v1")
      ) {
        bytes += Buffer.byteLength(JSON.stringify(receipt));
      }
      if ((run.focus && lease.operation === "read") || (run.input.calendar && ["draft","read"].includes(lease.operation)))
        bytes += Buffer.byteLength(JSON.stringify(output ?? null));
      for (const source of sources) {
        await saveCapture(db, run, lease.actionId, source);
        bytes +=
          Buffer.byteLength(source.passage) +
          (source.screenshot?.length ?? 0) +
          Buffer.byteLength(source.browserState ?? "");
      }
      for (const draft of drafts) {
        const ref = await saveDraft(db, run, draft);
        bytes += ref.size;
      }
      const { rowCount } = await db.query(
        // Cancellation and lease retirement already preserve the original
        // job and its test cases. Reconciliation must not erase or rebill it.
        `UPDATE chat_run_actions SET result_json=$3,
          receipt_json=CASE WHEN tool IN ('run_code','run_tests') AND receipt_json->>'status'='interrupted'
            THEN receipt_json ELSE $4::jsonb END,
          state=$5,updated_at=clock_timestamp()
        WHERE run_id=$1 AND id=$2 AND (
          (state='executing' AND goal_version=$6 AND $7<>'reconcile') OR
          (tool='send_invitation' AND effect='external' AND approved AND (
            (state='unknown' AND $7='reconcile') OR
            (state='pending' AND goal_version=$6 AND $7='effect' AND $5='failed'
              AND $4::jsonb->>'status' IN ('busy','unavailable') AND receipt_json IS NULL)
          )))`,
        [
          run.id,
          lease.actionId,
          JSON.stringify(output),
          JSON.stringify(receipt ?? null),
          result.action.uncertain ? "unknown" : result.action.retry
            ? "pending"
            : result.failure
              ? "failed"
              : "succeeded",
          run.goalVersion,
          lease.operation,
        ],
      );
      if (!rowCount) throw new RunError("stale");
    }
    if (
      work.plan &&
      JSON.stringify(work.plan) !== JSON.stringify(run.work.plan)
    ) {
      const items = parseChatPlanItems(work.plan);
      if (!items) throw new RunError("invalid");
      await db.query(
        `UPDATE chat_threads SET plan_json=$3,plan_updated_at=greatest(date_trunc('milliseconds',clock_timestamp()),
        coalesce(plan_updated_at,'-infinity'::timestamptz)+interval '1 millisecond') WHERE id=$1 AND user_id=$2`,
        [run.threadId, run.userId, JSON.stringify({ items })],
      );
    }
    const delay = Math.max(0, Math.min(result.delayMs ?? 0, 90_000));
    const status =
      run.status === "stopping" ? "stopping" : (result.status ?? "working");
    const actual = {
      ...result.usage,
      ...(result.action
        ? {
            storedBytes: bytes,
            draftRevisions: result.usage?.draftRevisions ?? result.action.drafts?.length ?? 0,
          }
        : {}),
    };
    const usage = await completeAttempt(db, run, actual, result.failure);
    if (
      usage.storedBytes > TASK_LIMITS.storedBytes ||
      usage.draftRevisions > TASK_LIMITS.draftRevisions
    )
      throw new RunError("budget");
    const { rowCount } = await db.query(
      `UPDATE chat_runs SET status=$2,previous_work=work_json,work_json=$3,usage_json=$4,
      last_message=$5,state_version=state_version+1,lease_until=NULL,slot_token=NULL,
      frozen_at=CASE WHEN $2='needs_input' THEN clock_timestamp() ELSE NULL END,
      next_wake_at=clock_timestamp()+$6::integer*interval '1 millisecond',
      recover_at=clock_timestamp()+$6::integer*interval '1 millisecond'+interval '3 minutes'
      WHERE id=$1 AND lease_generation=$7 AND state_version=$8 AND lease_until>clock_timestamp() AND goal_version=$9
        AND ($2<>'needs_input' OR deadline_at>clock_timestamp())
        AND ($10::uuid IS NULL OR (deadline_at>clock_timestamp() AND EXISTS (
          SELECT 1 FROM chat_run_actions a WHERE a.run_id=chat_runs.id AND a.id=$10
            AND a.effect='local' AND a.approved AND a.state IN ('succeeded','failed')
            AND (a.approval_json#>>'{preview,expiresAt}')::timestamptz>clock_timestamp())))`,
      [
        run.id,
        status,
        JSON.stringify(work),
        JSON.stringify(usage),
        clip(
          status === "stopping"
            ? "Stopping your task"
            : result.message.trim() || "Working on your task",
          500,
        ),
        delay,
        lease.generation,
        lease.version,
        lease.goalVersion,
        local ? lease.actionId : null,
      ],
    );
    if (!rowCount) throw new RunError("stale");
    await milestone(db, run.id);
    return result.delayMs;
  });
}
