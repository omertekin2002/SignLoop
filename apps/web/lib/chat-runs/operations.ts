import { randomUUID } from "node:crypto";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { isUuid } from "@/lib/utils";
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
import { nodeDraw } from "./retry-draw";
import { capacityWait } from "./retry-policy";
import {
  currentIdentity,
  enterWorkerScope,
  isWorkerFenced,
  workerAllowed,
} from "./runtime-fence";
import {
  saveCapture,
  saveDraft,
  saveProposals,
  type NewCapture,
  type NewDraft,
} from "./artifacts";
import { isJobSubmissionReceipt } from "./compute/handle";
import {
  isFinished,
  type ClaimIdentity,
  type RunRow,
  type Lease,
  type RunWork,
  type Proposal,
} from "./types";

export const LEASE_SECONDS = 120;
export const OPERATION_MS = 90_000;
/** Google Calendar read-backs of one uncertain send: recovery, Stop and owner checks. */
export const READBACKS_PER_SEND = 8;
/** One task slot covers at most this many reads in flight under one lease. */
export const MAX_PARALLEL_READS = 8;
/** Reads that change no run state and key nothing on the lease, so they may share one.
 * The claim and commit SQL check this list again. */
export const PARALLEL_TOOLS = [
  "search_web",
  "read_url",
  "http_get",
  "read_file",
  "read_source",
] as const;
export type GroupMember = {
  id: string;
  digest: string;
  tool: (typeof PARALLEL_TOOLS)[number];
};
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
  /** A read group, in ordinal order. Never set together with actionId. */
  group?: GroupMember[];
  /** Attempts and daily operations this claim charges; 1 unless streamed. */
  units?: number;
  /** The lease commits through commitLeased before saveStep. */
  streamed?: true;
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
    /** A delegation finished one stage and stays pending for the next wake. */
    resume?: boolean;
  };
  /** The final save of a read group. commitLeased already settled its members. */
  group?: { ids: string[] };
};
/** A fenced commit in the middle of a streamed lease. */
export type LeasedCommit = {
  actionId: string;
  sources?: NewCapture[];
  /** Group members only: the read's result, or pending with its retry delay. */
  settle?: {
    output: unknown;
    state: "succeeded" | "failed" | "pending";
    retryMs?: number;
  };
  /** Delegations only: replaces the receipt (stage start). */
  receipt?: unknown;
  /** Delegations only: records a child read's due time in receipt_json.retryAt[url]. */
  retry?: { url: string; delayMs: number };
  /** App-written, at most 500 characters. */
  message?: string;
};

/** Only local effects may supply code to run alongside the atomic checkpoint.
 * This callback can use the open database transaction and must never do I/O
 * outside it. A crash rolls back the claim, mutation, receipt and progress. */
export type StepCommit = (
  db: VercelPoolClient,
  run: RunRow,
) => Promise<StepResult>;

const isParallelTool = (tool: unknown): tool is GroupMember["tool"] =>
  (PARALLEL_TOOLS as readonly unknown[]).includes(tool);
// Delays reach SQL as whole milliseconds. saveStep never waits longer than 90 seconds.
const isDelay = (ms: unknown, min = 1): ms is number =>
  Number.isSafeInteger(ms) && (ms as number) >= min && (ms as number) <= 90_000;
/** Only a plain research run delegates: no calendar, contract or computation. */
const delegates = (row: RunRow) =>
  row.runtimeVersion === 1 &&
  !row.input.calendar &&
  !row.input.compute &&
  !row.input.focusContractId &&
  !row.focus;
const isRecord = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sameMembers = (ids: readonly string[], group: readonly string[]) =>
  ids.length === group.length &&
  [...ids].sort().join() === [...group].sort().join();
const capturedBytes = (source: NewCapture) =>
  Buffer.byteLength(source.passage) +
  (source.screenshot?.length ?? 0) +
  Buffer.byteLength(source.browserState ?? "") +
  (source.browserSteps ? Buffer.byteLength(JSON.stringify(source.browserSteps)) : 0) +
  Buffer.byteLength(source.browserLocation ?? "");

/** A read group or a streamed read charges `units` attempts and daily operations under one
 * lease. Any other combination of these fields is a bug in the caller. */
function claimUnits(op: Operation) {
  const units = op.units ?? 1;
  if (
    !Number.isSafeInteger(units) ||
    units < 1 ||
    units > MAX_PARALLEL_READS ||
    (units > 1 && !op.streamed) ||
    (op.streamed && (op.kind !== "read" || (!op.actionId && !op.group))) ||
    (op.group &&
      (op.actionId ||
        !op.streamed ||
        op.group.length !== units ||
        new Set(op.group.map((m) => m.id)).size !== units ||
        op.group.some(
          (m) =>
            !isUuid(m.id) ||
            typeof m.digest !== "string" ||
            !isParallelTool(m.tool),
        )))
  )
    throw new RunError("invalid");
  return units;
}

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
  // A submitted long job's receipt keeps its handle and stays running: the next wake probes and
  // collects it (compute/collect.ts).
  const retired = await db.query<{ effect: string }>(
    `UPDATE chat_run_actions SET state=CASE WHEN effect IN ('local','external') THEN 'unknown' ELSE 'pending' END,
       receipt_json=CASE WHEN tool IN ('run_code','run_tests') AND receipt_json->>'status'='running'
           AND NOT (receipt_json ? 'handle')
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

/** Fence late results. Never acquire a new scheduler generation or reset usage here.
 * The attempt INSERT records `identity` and is refused when the operator's controls or the
 * run's required contract refuse that worker (RunError "fenced"). */
export async function claimOperation(
  snapshot: RunRow,
  op: Operation,
  identity: ClaimIdentity = currentIdentity(),
): Promise<Lease> {
  const units = claimUnits(op);
  return runTransaction(async (db) => {
    await enterWorkerScope(db, identity);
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
    const reservation = finalizing ? {} : { ...op.amount, attempts: units };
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
    } else if (op.group) {
      // Every member must still be the exact pending parallel read the group was built from.
      // The claim's own retirement above has already returned executing members to pending.
      const { rowCount } = await db.query(
        `UPDATE chat_run_actions a SET state='executing',updated_at=clock_timestamp()
          FROM jsonb_to_recordset($4::jsonb) AS m(id uuid,digest text,tool text)
         WHERE a.run_id=$1 AND a.goal_version=$2 AND a.batch=$3
           AND a.id=m.id AND a.digest=m.digest AND a.tool=m.tool AND a.tool=ANY($5::text[])
           AND a.effect='read' AND a.state='pending' AND a.approval_json IS NULL`,
        [
          row.id,
          row.goalVersion,
          row.work.batch ?? null,
          JSON.stringify(op.group),
          [...PARALLEL_TOOLS],
        ],
      );
      if (rowCount !== units) throw new RunError("stale");
      // A group counts each member's retries from its captures and never reads the serial
      // counter (A17). It is cleared with the claim, not only by the group's save, so a counter
      // left by a serial episode cannot outlive a group whose save is lost and limit the retries
      // of a later serial read.
      await db.query(
        "UPDATE chat_runs SET work_json=work_json-'readRetries' WHERE id=$1 AND work_json ? 'readRetries'",
        [row.id],
      );
    } else if (op.actionId) {
      // A streamed single action is a delegation stage, and nothing else may commit mid-lease
      // under one action's identity.
      if (op.streamed && !delegates(row)) throw new RunError("invalid");
      const { rowCount } = await db.query(
        `UPDATE chat_run_actions SET state='executing',updated_at=clock_timestamp()
        WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND state='pending' AND effect=$4
          AND effect IN ('read','draft') AND (NOT $5::boolean OR (tool='delegate_research'
            AND batch=$6 AND approval_json IS NULL))`,
        [
          row.id,
          op.actionId,
          row.goalVersion,
          op.kind,
          Boolean(op.streamed),
          row.work.batch ?? null,
        ],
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
    ).catch((error: unknown) => {
      throw isWorkerFenced(error) ? new RunError("fenced") : error;
    });
    // No slot is needed to publish a previously checked result, cancel or report a hard limit.
    if (
      !finalizing &&
      !(await claimTaskSlot(db, row.userId, token, LEASE_SECONDS))
    )
      throw new RunError("capacity");
    if (!finalizing && !(await reserveDailyOperation(db, row.userId, units))) {
      // The transaction rolls back, slot included, so the step can be prepared again at
      // width one, where the midnight rule below decides as for any single read.
      if (units > 1) throw new RunError("narrow");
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
      ...(op.group ? { actionIds: op.group.map((m) => m.id) } : {}),
      ...(op.streamed ? { streamed: true as const } : {}),
      ...(lastReadback ? { lastReadback } : {}),
      identity,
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

/** A busy account, or a read that is not yet due, has no operation lease. Record one
 * visible wait and extend recovery only for the registered scheduler, without reserving
 * or charging. A worker the operator's controls refuse records nothing (RunError "fenced"),
 * so it never postpones recovery by an allowed deployment. */
export async function deferCapacity(
  snapshot: RunRow,
  delayMs: number,
  message = "Waiting for a background slot",
  identity: ClaimIdentity = currentIdentity(),
) {
  // Callers wait between half a second and the longest retry hint.
  if (!isDelay(delayMs, 500)) throw new RunError("invalid");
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
    if (!(await workerAllowed(db, identity, row.id)))
      throw new RunError("fenced");
    const changed = row.status !== "waiting" || row.message !== message;
    await db.query(
      `UPDATE chat_runs SET status='waiting',last_message=$2,state_version=state_version+$3::integer,
        next_wake_at=clock_timestamp()+$4::integer*interval '1 millisecond',
        recover_at=clock_timestamp()+$4::integer*interval '1 millisecond'+interval '3 minutes' WHERE id=$1`,
      [row.id, message, changed ? 1 : 0, delayMs],
    );
    if (changed) await milestone(db, row.id);
  });
}

/** deferCapacity for a busy slot or a spent daily cap, with the retry policy's capacity wait
 * (capacityWait): the same 8-15 s draw for the first 32 seconds of a wait for a slot, then a
 * quarter of the time that wait has lasted, at most 90 s. Only the current wait counts, never
 * an owner wait, a pause, a read's wait or the run's own work before it: a run that was not
 * already waiting for a slot starts at 0, and a wait that continues counts from its own
 * milestone, which this function wrote when the wait began (an unchanged wait writes none),
 * or from a claim since then, whichever is later. A later command's milestone restarts the
 * count, which can only shorten the wait. Measured on the database clock under the run lock,
 * with the same checks and update as deferCapacity. Returns the delay, for the worker to sleep. */
export async function deferForCapacity(
  snapshot: RunRow,
  identity: ClaimIdentity = currentIdentity(),
): Promise<number> {
  const message = "Waiting for a background slot";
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
    if (!(await workerAllowed(db, identity, row.id)))
      throw new RunError("fenced");
    const changed = row.status !== "waiting" || row.message !== message;
    let waited = 0;
    if (!changed) {
      const { rows } = await db.query<{ waited: number | string | null }>(
        `SELECT (extract(epoch FROM clock_timestamp()-greatest(
            (SELECT e.created_at FROM chat_run_events e WHERE e.run_id=$1 ORDER BY e.seq DESC LIMIT 1),
            (SELECT max(a.started_at) FROM chat_run_attempts a WHERE a.run_id=$1)))*1000)::double precision
          AS waited`,
        [row.id],
      );
      waited = Number(rows[0]?.waited ?? 0);
    }
    const delayMs = capacityWait(nodeDraw, waited);
    if (!isDelay(delayMs, 500)) throw new RunError("invalid");
    await db.query(
      `UPDATE chat_runs SET status='waiting',last_message=$2,state_version=state_version+$3::integer,
        next_wake_at=clock_timestamp()+$4::integer*interval '1 millisecond',
        recover_at=clock_timestamp()+$4::integer*interval '1 millisecond'+interval '3 minutes' WHERE id=$1`,
      [row.id, message, changed ? 1 : 0, delayMs],
    );
    if (changed) await milestone(db, row.id);
    return delayMs;
  });
}

/** The fenced mid-lease commit of a streamed lease, as beginJob and reserveBrowser commit:
 * one member's capture and result for a read group, or captures, the receipt and a child
 * read's due time for a delegation. It never bumps state_version or touches the lease, so
 * the watcher and owner commands are unaffected, and saveStep still settles and ends the
 * lease. Returns the stored bytes of its captures and the due time the database recorded. */
export async function commitLeased(
  lease: Lease,
  c: LeasedCommit,
  signal?: AbortSignal,
): Promise<{ bytes: number; retryAt?: string }> {
  return runTransaction(async (db) => {
    // Owner SHARE, thread and run FOR UPDATE, same version, live lease and slot.
    const run = await lockedAttempt(db, lease);
    // Stop also bumps the version, so lockedAttempt already refuses it.
    if (run.status === "stopping") throw new RunError("stale");
    const group = lease.actionIds;
    const { settle, retry } = c;
    if (
      lease.operation !== "read" ||
      !lease.streamed ||
      (group
        ? !group.includes(c.actionId) ||
          !settle ||
          c.receipt !== undefined ||
          retry
        : c.actionId !== lease.actionId || settle) ||
      (c.sources?.length ?? 0) > (group ? 1 : MAX_PARALLEL_READS) ||
      (settle &&
        (settle.state === "pending"
          ? // A retry is scheduled only for a send that reached the network, so it carries
            // that send's capture, and the SQL below counts it with the earlier ones.
            !isDelay(settle.retryMs) ||
            !isRecord(settle.output) ||
            c.sources?.length !== 1
          : !["succeeded", "failed"].includes(settle.state) ||
            settle.retryMs !== undefined)) ||
      (retry &&
        (!isDelay(retry.delayMs) ||
          typeof retry.url !== "string" ||
          !retry.url ||
          retry.url.length > 4096))
    )
      throw new RunError("invalid");
    const live = await db.query(
      `SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND batch=$4
        AND state='executing' AND effect='read' AND approval_json IS NULL
        AND CASE WHEN $5::boolean THEN tool=ANY($6::text[]) ELSE tool='delegate_research' END
        FOR UPDATE`,
      [
        run.id,
        c.actionId,
        run.goalVersion,
        run.work.batch ?? null,
        Boolean(group),
        [...PARALLEL_TOOLS],
      ],
    );
    if (!live.rowCount) throw new RunError("stale");
    let bytes = 0;
    for (const source of c.sources ?? []) {
      await saveCapture(db, run, c.actionId, source);
      bytes += capturedBytes(source);
    }
    if (settle) {
      // Only a page read or fetch that was sent is retried. Captures are counted after this
      // send's own, which a pending settle must carry, so a fourth send is never scheduled.
      const { rowCount } = await db.query(
        `UPDATE chat_run_actions SET state=$4,updated_at=clock_timestamp(),
          result_json=CASE WHEN $5::integer IS NULL THEN $3::jsonb
            ELSE jsonb_set($3::jsonb,'{retryAt}',to_jsonb(clock_timestamp()+$5::integer*interval '1 millisecond')) END
        WHERE run_id=$1 AND id=$2 AND (($4<>'pending' AND $5::integer IS NULL) OR ($4='pending'
          AND $5::integer IS NOT NULL AND tool IN ('read_url','http_get')
          AND (SELECT count(*) FROM chat_run_sources s WHERE s.run_id=$1 AND s.action_id=$2) BETWEEN 1 AND 2))`,
        [
          run.id,
          c.actionId,
          JSON.stringify(settle.output ?? null),
          settle.state,
          settle.retryMs ?? null,
        ],
      );
      if (!rowCount) throw new RunError("invalid");
    }
    if (c.receipt !== undefined)
      await db.query(
        "UPDATE chat_run_actions SET receipt_json=$3 WHERE run_id=$1 AND id=$2",
        [run.id, c.actionId, JSON.stringify(c.receipt)],
      );
    let retryAt: string | undefined;
    if (retry) {
      const { rows } = await db.query<{ retryAt: string | null }>(
        `UPDATE chat_run_actions SET receipt_json=jsonb_set(receipt_json,ARRAY['retryAt',$3::text],
          to_jsonb(clock_timestamp()+$4::integer*interval '1 millisecond'))
        WHERE run_id=$1 AND id=$2 AND jsonb_typeof(receipt_json->'retryAt')='object'
        RETURNING receipt_json->'retryAt'->>$3::text AS "retryAt"`,
        [run.id, c.actionId, retry.url, retry.delayMs],
      );
      // The stage start writes retryAt:{}. A due time that was not stored could be skipped.
      retryAt = rows.length === 1 ? (rows[0]!.retryAt ?? undefined) : undefined;
      if (!retryAt) throw new RunError("invalid");
    }
    // A lease that reads has ended any wait, so the owner never sees "Waiting" beside reading
    // progress. The version and lease stay, so the lease and owner commands stay current.
    const message = c.message?.trim();
    if (message || run.status === "waiting")
      await db.query(
        `UPDATE chat_runs SET status=CASE WHEN status='waiting' THEN 'working' ELSE status END,
          last_message=$2 WHERE id=$1`,
        [run.id, message ? clip(message, 500) : "Working on your task"],
      );
    // One event per commit refreshes the owner's view.
    await milestone(db, run.id);
    return { bytes, ...(retryAt ? { retryAt } : {}) };
  }, signal);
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

/** Stored bytes of the captures commitLeased saved under this lease, from the ledger.
 * Captures of the same actions under earlier leases were settled by those leases. */
async function leasedBytes(db: VercelPoolClient, lease: Lease) {
  const { rows } = await db.query<{ bytes: string }>(
    `SELECT coalesce(sum(octet_length(s.passage)+coalesce(octet_length(s.screenshot),0)
        +coalesce(octet_length(s.browser_state),0)),0)::text AS bytes
      FROM chat_run_sources s WHERE s.run_id=$1 AND s.action_id=ANY($2::uuid[])
        AND s.captured_at>=(SELECT started_at FROM chat_run_attempts WHERE run_id=$1 AND generation=$3)`,
    [lease.id, lease.actionIds ?? [lease.actionId], lease.generation],
  );
  return Number(rows[0]!.bytes);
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
    const group = lease.actionIds;
    const resume = result.action?.resume === true;
    // Only a delegation stage, or a long job's submit (its handle committed), leaves its action
    // pending for the next wake.
    const stage = lease.operation === "read" && lease.streamed;
    const submitted =
      lease.operation === "draft" &&
      !lease.streamed &&
      isJobSubmissionReceipt(result.action?.receipt);
    if (
      Boolean(result.group) !== Boolean(group) ||
      (group &&
        (lease.operation !== "read" ||
          !lease.streamed ||
          result.proposals ||
          result.action ||
          !sameMembers(result.group?.ids ?? [], group))) ||
      // A streamed lease saved its captures through commitLeased.
      (lease.streamed && result.action?.sources?.length) ||
      (resume &&
        ((!stage && !submitted) ||
          !lease.actionId ||
          result.action?.retry ||
          result.action?.uncertain ||
          result.failure ||
          work.next !== "act" ||
          work.batch !== run.work.batch ||
          (result.status ?? "working") !==
            (result.delayMs ? "waiting" : "working")))
    )
      throw new RunError("invalid");
    // A member whose commit was lost is still executing. The surrender retires it.
    if (
      group &&
      (
        await db.query(
          "SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND id=ANY($2::uuid[]) AND state='executing'",
          [run.id, group],
        )
      ).rowCount
    )
      throw new RunError("stale");
    const committed = lease.streamed ? await leasedBytes(db, lease) : 0;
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
        (receipt.kind === "compute-v1" || receipt.kind === "contract-v1" || receipt.kind === "calendar-v1" || receipt.kind === "browser-v2")
      ) {
        bytes += Buffer.byteLength(JSON.stringify(receipt));
      }
      if ((run.focus && lease.operation === "read") || (run.input.calendar && ["draft","read"].includes(lease.operation)))
        bytes += Buffer.byteLength(JSON.stringify(output ?? null));
      for (const source of sources) {
        await saveCapture(db, run, lease.actionId, source);
        bytes += capturedBytes(source);
      }
      for (const draft of drafts) {
        const ref = await saveDraft(db, run, draft);
        bytes += ref.size;
      }
      const { rowCount } = await db.query(
        // Cancellation and lease retirement already preserve the original
        // job and its test cases. Reconciliation must not erase or rebill it.
        // A delegation denied after a switch flip keeps its child record.
        `UPDATE chat_run_actions SET result_json=$3,
          receipt_json=CASE WHEN tool IN ('run_code','run_tests') AND receipt_json->>'status'='interrupted'
            THEN receipt_json WHEN tool='delegate_research' AND jsonb_typeof($4::jsonb)='null'
            THEN receipt_json ELSE $4::jsonb END,
          state=$5,updated_at=clock_timestamp()
        WHERE run_id=$1 AND id=$2 AND (NOT $8::boolean OR tool='delegate_research'
          OR (tool IN ('run_code','run_tests') AND $4::jsonb ? 'handle'
            AND receipt_json->'handle'=$4::jsonb->'handle')) AND (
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
          resume
            ? "pending"
            : result.action.uncertain ? "unknown" : result.action.retry
              ? "pending"
              : result.failure
                ? "failed"
                : "succeeded",
          run.goalVersion,
          lease.operation,
          resume,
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
            storedBytes: bytes + committed,
            draftRevisions: result.usage?.draftRevisions ?? result.action.drafts?.length ?? 0,
          }
        : group
          ? { storedBytes: committed }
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
      last_message=$5,state_version=state_version+1,lease_until=NULL,slot_token=NULL,fault_count=0,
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
