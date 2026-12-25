import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canStartTask, canWork, taskContractsEnabled } from "./policy";
import { answerApproval } from "./approvals";
import { carryForUpdate } from "./records";
import { storableText } from "./text";
import { MAX_CHAT_MESSAGE_LENGTH } from "@/lib/chat-history-bounds";
import {
  canonicalDigest,
  charge,
  insertRun,
  isTurn,
  lockRun,
  milestone,
  RunError,
  runTransaction,
} from "./store";
import type { VercelPoolClient } from "@vercel/postgres";
import {
  initialWork,
  isFinished,
  type RunCommand,
  type RunRow,
  type RunStatus,
} from "./types";

const change = z
  .string()
  .min(1)
  .max(MAX_CHAT_MESSAGE_LENGTH)
  .refine((s) => s.trim().length > 0 && storableText(s));
export const commandSchema = z.strictObject({
  commandId: z.uuid(),
  expectedVersion: z.number().int().positive(),
  action: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("pause") }),
    z.strictObject({ type: z.literal("resume") }),
    z.strictObject({ type: z.literal("stop") }),
    z.strictObject({
      type: z.literal("approval"),
      operationId: z.uuid().toLowerCase(),
      approved: z.boolean(),
    }),
    z.strictObject({ type:z.literal("reconcile"),operationId:z.uuid().toLowerCase() }),
    z.strictObject({ type: z.literal("cancel_job"), jobId: z.uuid() }),
    z.strictObject({ type: z.literal("steer"), text: change }),
    z.strictObject({ type: z.literal("queue_next"), text: change }),
  ]),
});
export type CommandSubmission = {
  commandId: string;
  expectedVersion: number;
  action: RunCommand;
};

/** Where this calendar task's one invitation stands. "unsettled": claimed and
 * possibly in flight, or its outcome is unknown; only read-back or Stop can
 * resolve it. "decided": sent, declined or refused; a task never sends a second
 * invitation, so a new direction could never act. Callers hold the run lock,
 * which serializes this with the send's claim. */
async function sendState(
  db: VercelPoolClient,
  run: Pick<RunRow, "id" | "input">,
): Promise<"unsettled" | "decided" | null> {
  if (!run.input.calendar) return null;
  const { rows } = await db.query<{ state: string }>(
    `SELECT state FROM chat_run_actions WHERE run_id=$1 AND effect='external'
      AND state IN ('unknown','executing','succeeded','denied','failed')`,
    [run.id],
  );
  if (rows.some((row) => row.state === "unknown" || row.state === "executing"))
    return "unsettled";
  return rows.length ? "decided" : null;
}

export async function submitCommand(
  userId: string,
  id: string,
  submission: CommandSubmission,
) {
  const { commandId, expectedVersion, action } =
    commandSchema.parse(submission);
  const fingerprint = canonicalDigest(action);
  return runTransaction(async (db) => {
    const thread = await db.query<{
      threadId: string;
      runtimeVersion: number;
    }>(
      `SELECT t.id AS "threadId", r.runtime_version AS "runtimeVersion" FROM chat_threads t JOIN chat_runs r ON r.thread_id=t.id
        WHERE r.id=$1 AND t.user_id=$2`,
      [id, userId],
    );
    if (!thread.rows[0]) throw new RunError("gone");
    // Before any lock: a unified turn's worker must never wait for a command that cannot apply.
    if (isTurn(thread.rows[0])) throw new RunError("parked");
    const run = await lockRun(db, {
      userId,
      id,
      threadId: thread.rows[0].threadId,
    });
    const existing = await db.query<{
      digest: string;
      seq: number;
      version: number;
    }>(
      `SELECT digest,seq,applied_version AS version FROM chat_run_commands WHERE run_id=$1 AND command_id=$2`,
      [id, commandId],
    );
    if (existing.rows[0]) {
      const old = existing.rows[0];
      if (old.digest !== fingerprint) throw new RunError("conflict");
      return { seq: old.seq, appliedVersion: old.version, duplicate: true };
    }
    // A phone may receive another tab's final event after pressing Stop. The
    // outcome is immutable and the owner can still read the current snapshot.
    if (
      action.type === "stop" &&
      (run.status === "stopping" || isFinished(run.status))
    )
      return {
        seq: run.commandSeq,
        appliedVersion: run.version,
        duplicate: true,
      };
    if (
      isFinished(run.status) ||
      run.status === "queued" ||
      run.status === "stopping"
    )
      throw new RunError("conflict");
    if (
      action.type !== "stop" &&
      (expectedVersion !== run.version ||
        run.remainingMs <= 0 ||
        run.commandSeq >= 100 ||
        (run.expiresAt && run.expiresAt <= run.asOf))
    )
      throw new RunError("stale");
    // Reading, pausing and stopping remain available after enrollment ends.
    // A previously acknowledged command can always be replayed above.
    if (
      (action.type === "steer" || action.type === "resume") &&
      !canWork(userId)
    )
      throw new RunError("conflict");
    let status: RunStatus = run.status;
    let message = run.message;
    let work = run.work;
    let goalVersion = run.goalVersion;
    const isQueue = action.type === "queue_next";
    switch (action.type) {
      case "approval": {
        const pending = await answerApproval(
          db,
          run,
          action.operationId,
          action.approved,
        );
        status = pending ? "needs_input" : "working";
        message = pending
          ? "Decision saved. Review the remaining changes."
          : "Decisions saved. Continuing your task.";
        break;
      }
      case "reconcile": {
        if (run.runtimeVersion!==3 || run.status!=="needs_input" || run.leaseLive || !(
          await db.query(`SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND id=$2 AND tool='send_invitation'
            AND effect='external' AND approved AND state='unknown' AND receipt_json->>'kind'='calendar-v1'`,
            [id,action.operationId])
        ).rowCount) throw new RunError("stale");
        status="working";
        message="Checking the original event in Google Calendar. Nothing will be resent.";
        break;
      }
      case "cancel_job": {
        // A job running under the live lease, or a submitted long job between probes (pending,
        // or executing after its lease ended), which needs no live lease.
        const { rows: jobs } = await db.query<{
          state: string;
          submitted: boolean;
        }>(
          `SELECT state, receipt_json ? 'handle' AS submitted FROM chat_run_actions
           WHERE run_id=$1 AND id=$2 AND state IN ('pending','executing')
           AND goal_version=$3 AND tool IN ('run_code','run_tests') AND receipt_json->>'status'='running'`,
          [id, action.jobId, run.goalVersion],
        );
        const job = jobs[0];
        const live = job?.state === "executing" && run.leaseLive;
        const submitted =
          job?.submitted && (job.state === "pending" || !run.leaseLive);
        if (!job || run.expiresAt || (!live && !submitted))
          throw new RunError("stale");
        status = "paused";
        message = "Cancelling the job. Task paused for up to 24 hours.";
        break;
      }
      case "pause":
        if (run.status === "paused" || run.status === "needs_input")
          throw new RunError("conflict");
        // Pausing would abort a send in flight and leave its outcome unknown, or,
        // between approval and the claim, abort its checks and spend its reservation.
        if (
          (await sendState(db, run)) === "unsettled" ||
          (run.input.calendar &&
            (await db.query(
              "SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND effect='external' AND state='pending' AND approved",
              [run.id],
            )).rowCount)
        )
          throw new RunError("unsettled");
        status = "paused";
        message = "Paused. Resume within 24 hours.";
        break;
      case "resume":
        if (run.status !== "paused") throw new RunError("conflict");
        status = "working";
        message = "Resuming your task";
        break;
      case "stop":
        status = "stopping";
        message = "Stopping your task";
        break;
      case "steer":
        // An uncertain dispatch cannot be superseded by instructions to
        // prepare or send another version. Only read-back or Stop can resolve it.
        // Once the invitation is decided, a new direction needs a new task.
        {
          const send = await sendState(db, run);
          if (send) throw new RunError(send);
        }
        if (run.work.amendments.length >= 12) throw new RunError("capacity");
        goalVersion++;
        // Invalidate every verdict and proposal. Preserve the source and draft ledgers and
        // complete exchanges, never a pending call without its result. Passing checks the
        // update cannot affect stay, under their old goal version, so the worker can reuse
        // their sources; they never count for publication. Every other record, the reviews,
        // blockers and assumptions are logged as set aside. The check sequence carries over.
        work = {
          ...initialWork(),
          ...carryForUpdate(run.work, action.text, goalVersion),
          history: run.work.history,
          discardedDrafts: run.work.discardedDrafts,
          amendments: [...run.work.amendments, action.text],
        };
        status = run.status === "paused" ? "paused" : "working";
        message = "Updated the goal. The affected results need a fresh check.";
        break;
      case "queue_next":
        if (
          !canStartTask(userId) ||
          (run.input.focusContractId &&
            (!run.focus || !taskContractsEnabled(userId)))
        )
          throw new RunError("conflict");
        if (
          (
            await db.query(
              "SELECT id FROM chat_runs WHERE thread_id=$1 AND status='queued'",
              [run.threadId],
            )
          ).rowCount
        )
          throw new RunError("conflict");
        await insertRun(
          db,
          run.threadId,
          randomUUID(),
          {
            text: action.text,
            files: [],
            budgetMinutes: run.input.budgetMinutes,
            ...(run.focus ? { focusContractId: run.focus.contractId } : {}),
          },
          true,
          run.focus ?? undefined,
        );
        break;
    }
    const seq = run.commandSeq + 1;
    // Queueing a separate question must not invalidate work in flight on this one.
    const version = run.version + (isQueue ? 0 : 1);
    if (!isQueue && action.type !== "resume" && action.type !== "approval") {
      await db.query(
        "UPDATE chat_sandbox_cleanup SET due_at=clock_timestamp() WHERE run_id=$1",
        [id],
      );
      // A submitted long job between probes is pending with its handle.
      await db.query(
        `UPDATE chat_run_actions SET receipt_json=receipt_json ||
          '{"status":"interrupted","summary":"Job interrupted. Its result was discarded."}'::jsonb
          WHERE run_id=$1 AND (state='executing' OR (state='pending' AND receipt_json ? 'handle'))
          AND tool IN ('run_code','run_tests') AND receipt_json->>'status'='running'`,
        [id],
      );
    }
    if (action.type === "stop" || action.type === "steer") {
      await db.query(
        `UPDATE chat_run_actions SET state=CASE WHEN effect IN ('local','external') AND state='executing'
          THEN 'unknown' ELSE 'obsolete' END, updated_at=clock_timestamp()
        WHERE run_id=$1 AND state IN ('pending','executing','proposed')`,
        [id],
      );
    }
    await db.query(
      `INSERT INTO chat_run_commands(run_id,command_id,seq,digest,body,applied_version)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, commandId, seq, fingerprint, JSON.stringify(action), version],
    );
    const { rowCount } = await db.query(
      `UPDATE chat_runs SET command_seq=$2,state_version=$3,status=$4,goal_version=$5,
      work_json=$6,previous_work=CASE WHEN goal_version<>$5 THEN NULL ELSE previous_work END,
      last_message=$7,
      deadline_at=CASE WHEN frozen_at IS NOT NULL AND $4 NOT IN ('paused','needs_input')
        THEN deadline_at+(clock_timestamp()-frozen_at) ELSE deadline_at END,
      frozen_at=CASE WHEN $4 IN ('paused','needs_input') THEN coalesce(frozen_at,clock_timestamp()) ELSE NULL END,
      delivery_until=CASE WHEN $4='stopping' THEN NULL ELSE delivery_until END,
      next_wake_at=CASE WHEN $8 THEN next_wake_at ELSE clock_timestamp() END,
      recover_at=CASE WHEN $8 THEN recover_at WHEN workflow_id IS NULL OR $4='stopping' THEN clock_timestamp()
        ELSE least(recover_at,clock_timestamp()+interval '90 seconds') END
      WHERE id=$1 AND ($4='stopping' OR (deadline_at>coalesce(frozen_at,clock_timestamp())
        AND (frozen_at IS NULL OR frozen_at>clock_timestamp()-interval '24 hours')))`,
      [
        id,
        seq,
        version,
        status,
        goalVersion,
        JSON.stringify(work),
        message,
        isQueue,
      ],
    );
    if (!rowCount) throw new RunError("stale");
    await milestone(db, id);
    if (isQueue) await charge(db, userId);
    return { seq, appliedVersion: version, duplicate: false };
  });
}
