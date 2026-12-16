import { z } from "zod";
import { sql } from "@vercel/postgres";
import { ensureSchema } from "@/lib/server-db";
import { stageChatObject } from "@/lib/chat-file-storage";
import { lockedAttempt, type Operation } from "../operations";
import { milestone, runTransaction, RunError } from "../store";
import type { Lease, RunAction, RunRow } from "../types";
import type { TaskContext } from "../context";
import type { ToolOutcome } from "../task-tools";
import { acknowledgeRemoval } from "./cleanup";
import {
  JOB_MARGIN_SECONDS,
  jobHandle,
  runningHandle,
  type JobHandle,
} from "./handle";
import { jobs, type JobReceipt } from "./jobs";
import {
  collectSandbox,
  probeSandbox,
  SANDBOX_SECONDS,
  startSandbox,
  type Program,
} from "./sandbox";
import { TableError, type Table } from "./table";
import { finishJob, jobAmount, materialize, settleJob } from "./tools";

export {
  JOB_MARGIN_SECONDS,
  LONG_JOB_MAX_SECONDS,
  LONG_JOB_MIN_SECONDS,
} from "./handle";

/** The waits before each probe after the submit: 10 s, 20 s, then every 30 s. */
export const PROBE_DELAYS_MS = [10_000, 20_000, 30_000] as const;
/** Each call a probe makes to the Sandbox service. */
export const PROBE_TIMEOUT_MS = 5_000;
/** How much a probe that finds the program finished extends the idle machine's timeout. */
export const COLLECT_WINDOW_MS = 120_000;
/** A machine's timeout is never extended beyond its lifetime plus this. */
export const MAX_IDLE_EXTENSION_MS = 300_000;
export const STILL_RUNNING = "Your program is still running";
const GONE =
  "The isolated machine stopped before its result was collected. No output was accepted.";
const overdue = (handle: JobHandle) =>
  `The program ran past its ${jobMinutes(handle.wallSeconds)}-minute limit and was stopped. No output was accepted.`;

/** A long job's machine lifetime: its wall limit plus the margin for the receipt. */
export const lifetimeOf = (wall: number) => wall + JOB_MARGIN_SECONDS;
/** Daily machines a long job counts as: one per 45 seconds of its lifetime (240 s → 6 of 12). */
export const jobUnits = (wall: number) =>
  Math.ceil(lifetimeOf(wall) / SANDBOX_SECONDS);
export const jobMinutes = (wall: number) => Math.ceil(wall / 60);

/** What a probe found: the supervisor still running, finished with its exit code, its machine
 * gone, or no answer from the service. */
export type ProbeResult = {
  state: "running" | "finished" | "gone" | "unknown";
  exitCode?: number;
};

/** Start the program detached on a new machine and describe where it runs. On any failure the
 * machine is removed (or its removal is left to the cleanup intent) and no handle is returned. */
export async function startDetachedJob(
  name: string,
  program: Program,
  wall: number,
  submitGeneration: number,
  signal: AbortSignal,
): Promise<{ handle: JobHandle } | { handle: null; removed: boolean }> {
  const started = await startSandbox(name, program, wall, signal);
  if (started.command === null)
    return { handle: null, removed: started.removed };
  const at = Date.now();
  return {
    handle: jobHandle.parse({
      name,
      command: started.command,
      startedAt: new Date(at).toISOString(),
      deadlineAt: new Date(at + wall * 1000).toISOString(),
      wallSeconds: wall,
      lifetimeSeconds: lifetimeOf(wall),
      submitGeneration,
    }),
  };
}

/**
 * Record the started job's handle in its receipt, fenced like beginJob: the live lease of the
 * submitting attempt, the action executing with a running receipt and no handle yet. The cleanup
 * intent becomes due a minute after the supervisor's wall limit.
 */
export function commitJobHandle(
  lease: Lease,
  handle: JobHandle,
  signal: AbortSignal,
) {
  return runTransaction(async (db) => {
    const run = await lockedAttempt(db, lease);
    if (
      lease.operation !== "draft" ||
      !lease.actionId ||
      run.status === "stopping" ||
      handle.submitGeneration !== lease.generation
    )
      throw new RunError("stale");
    const { rowCount } = await db.query(
      `UPDATE chat_run_actions SET receipt_json=jsonb_set(receipt_json,'{handle}',$4::jsonb),
         updated_at=clock_timestamp()
       WHERE run_id=$1 AND id=$2 AND goal_version=$3 AND state='executing' AND effect='draft'
         AND tool IN ('run_code','run_tests') AND receipt_json->>'kind'='compute-v1'
         AND receipt_json->>'status'='running' AND NOT (receipt_json ? 'handle')`,
      [run.id, lease.actionId, run.goalVersion, JSON.stringify(handle)],
    );
    if (!rowCount) throw new RunError("stale");
    await db.query(
      `UPDATE chat_sandbox_cleanup SET due_at=$3::timestamptz+interval '60 seconds'
       WHERE name=$1 AND run_id=$2`,
      [handle.name, run.id, handle.deadlineAt],
    );
    await milestone(db, run.id);
  }, signal);
}

/** The submit's outcome: the action stays pending with its handle and the run waits for the
 * first probe. Nothing is charged until the collect. */
export function submitOutcome(
  id: string,
  plan: JobReceipt,
  handle: JobHandle,
): ToolOutcome {
  return {
    output: { jobId: id, status: "running", summary: plan.summary },
    receipt: { ...plan, handle },
    message: plan.summary,
    usage: { sandboxSeconds: 0 },
    resume: true,
    delayMs: PROBE_DELAYS_MS[0],
  };
}

// The intent named by the handle moves only while its job is still the run's running job and the
// run is neither stopping, paused, waiting on its owner nor finished: owner commands make it due.
const MOVE_INTENT = `UPDATE chat_sandbox_cleanup c SET due_at=greatest(c.due_at,$3::timestamptz)
  WHERE c.name=$1 AND c.run_id=$2 AND EXISTS (
    SELECT 1 FROM chat_runs r JOIN chat_run_actions a ON a.run_id=r.id
    WHERE r.id=$2 AND r.completed_at IS NULL AND r.frozen_at IS NULL
      AND r.status NOT IN ('stopping','paused','needs_input')
      AND a.tool IN ('run_code','run_tests') AND a.state IN ('pending','executing')
      AND a.receipt_json->>'status'='running' AND a.receipt_json->'handle'->>'name'=$1)`;

/**
 * Where a submitted job stands, with no claim, slot, daily operation or model call. When the
 * program has finished, the idle machine's timeout is extended (within MAX_IDLE_EXTENSION_MS of
 * its lifetime) and the cleanup intent moves to a minute after the new expiry, so the result is
 * not lost while the collect waits for a slot.
 */
export async function probeJob(
  handle: JobHandle,
  signal: AbortSignal,
  run: Pick<RunRow, "id">,
): Promise<ProbeResult> {
  const probe = await probeSandbox(
    handle.name,
    handle.command,
    {
      extendMs: COLLECT_WINDOW_MS,
      capMs: handle.lifetimeSeconds * 1000 + MAX_IDLE_EXTENSION_MS,
      timeoutMs: PROBE_TIMEOUT_MS,
    },
    signal,
  );
  if (probe.state !== "finished") return { state: probe.state };
  if (probe.timeoutMs !== undefined) {
    const due = Date.parse(handle.startedAt) + probe.timeoutMs + 60_000;
    await ensureSchema();
    await sql.query(MOVE_INTENT, [
      handle.name,
      run.id,
      new Date(due).toISOString(),
    ]);
  }
  return { state: "finished", exitCode: probe.exitCode };
}

/** The wait before the next probe: 10 s, 20 s, then 30 s apart from the start, and never past
 * two seconds after the wall limit (or, once past that, five seconds after it). */
export function probeDelay(handle: JobHandle, now: number) {
  const elapsed = now - Date.parse(handle.startedAt);
  const last = PROBE_DELAYS_MS.length - 1;
  let probes = 0;
  // Probes so far, counted on the schedule from the start; a wake a second early counts.
  const delay = (n: number) => PROBE_DELAYS_MS[Math.min(n, last)]!;
  for (
    let at = delay(0);
    at <= elapsed + 1_000 && probes < 1_000;
    at += delay(probes)
  )
    probes++;
  const next = delay(probes);
  const deadline = Date.parse(handle.deadlineAt);
  const target = now < deadline + 2_000 ? deadline + 2_000 : deadline + 5_000;
  return Math.max(500, Math.min(next, target - now));
}

export type CollectPlan = {
  operation: Operation;
  collect: (lease: Lease) => Promise<ToolOutcome>;
};

/**
 * Plan a submitted job from its probe. Still running (or no answer) before five seconds past its
 * wall limit: one visible wait for the next probe. Finished, gone or late: the collect, a claimed
 * draft that reserves the machine's lifetime and the result's bytes (and, for a report, one draft
 * revision and its bytes).
 */
export function planCollect(
  run: RunRow,
  ctx: TaskContext,
  action: RunAction,
  signal: AbortSignal,
  job: { id: string; probe: ProbeResult },
): { waitMs: number; message: string } | CollectPlan {
  const handle = runningHandle(action.receipt);
  if (!handle || job.id !== action.id) throw new RunError("stale");
  const now = Date.now();
  const late = now >= Date.parse(handle.deadlineAt) + 5_000;
  if (!late && (job.probe.state === "running" || job.probe.state === "unknown"))
    return { waitMs: probeDelay(handle, now), message: STILL_RUNNING };
  return {
    operation: {
      kind: "draft",
      actionId: action.id,
      amount: jobAmount(
        { sandboxSeconds: handle.lifetimeSeconds, storedBytes: 160 * 1024 },
        action.input,
      ),
    },
    collect: (lease) => collectJob(run, ctx, lease, action, handle, signal),
  };
}

/** Computation time already charged to this action by its earlier attempts: the submit (0 when it
 * saved) and any attempt retired as uncertain with its whole reservation. */
async function chargedSeconds(lease: Lease, actionId: string) {
  await ensureSchema();
  const { rows } = await sql.query<{ seconds: number }>(
    `SELECT coalesce(sum(coalesce((coalesce(charged,reservation)->>'sandboxSeconds')::integer,0)),0)::integer
        AS seconds
      FROM chat_run_attempts WHERE run_id=$1 AND action_id=$2 AND generation<$3`,
    [lease.id, actionId, lease.generation],
  );
  return rows[0]?.seconds ?? 0;
}

/**
 * The collect, under its claim: reattach, read a finished job's results as a synchronous job's are
 * read, remove the machine and settle the result as settleJob does. A job still running before its
 * limit has passed is left alone (RunError "stale"; the next wake probes again). The run is charged
 * the job's seconds from its start to now, capped at its lifetime, less what earlier attempts of
 * the action were charged, so a job is charged once whatever leases were lost.
 */
async function collectJob(
  run: RunRow,
  ctx: TaskContext,
  lease: Lease,
  action: RunAction,
  handle: JobHandle,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  if (lease.actionId !== action.id || lease.operation !== "draft")
    throw new RunError("stale");
  const [job] = jobs([action]);
  if (!job) throw new RunError("stale");
  const { handle: _handle, ...record } = job.record;
  const build = record.buildId
    ? jobs(ctx.actions).find((j) => j.id === record.buildId)
    : undefined;
  if (record.buildId && !build) throw new RunError("unverified");
  // The report's source rows are reopened before the machine is touched, so a storage outage
  // leaves the result to be collected again.
  let source: Table | undefined;
  let problem: string | undefined;
  if (record.report)
    try {
      source = (await materialize(run, ctx, record)).source;
    } catch (error) {
      if (!(error instanceof TableError) && !(error instanceof z.ZodError))
        throw error;
      problem =
        error instanceof TableError
          ? error.message
          : "The report could not be checked.";
    }
  const machine = await collectSandbox(
    handle.name,
    handle.command,
    !!record.report,
    Date.parse(handle.deadlineAt) + 5_000,
    signal,
  );
  if (machine.state === "running" || machine.state === "unknown")
    throw new RunError("stale");
  if (machine.removed) await acknowledgeRemoval(handle.name).catch(() => {});
  signal.throwIfAborted();
  const seconds = Math.min(
    handle.lifetimeSeconds,
    Math.max(1, Math.ceil((Date.now() - Date.parse(handle.startedAt)) / 1000)),
  );
  const charge = Math.max(
    0,
    seconds - (await chargedSeconds(lease, action.id)),
  );
  const done: JobReceipt = { ...record, seconds };
  if (machine.state === "overdue")
    return finishJob(action.id, done, overdue(handle), undefined, charge);
  if (machine.state === "gone")
    return finishJob(action.id, done, GONE, undefined, charge);
  if (problem) return finishJob(action.id, done, problem, undefined, charge);
  const settled = settleJob(
    ctx,
    action.id,
    done,
    build,
    source,
    machine.removed ? machine.result : null,
    charge,
  );
  // The collect does not pass through the menu, which stages a tool's drafts.
  for (const draft of settled.drafts ?? [])
    draft.object = await stageChatObject(
      run.userId,
      draft.file.mediaType,
      Buffer.from(draft.file.data, "base64"),
      signal,
    );
  signal.throwIfAborted();
  return settled;
}
