import type { VercelPoolClient } from "@vercel/postgres";
import {
  appendChatTurnInTransaction,
  getChatTurnByTurnId,
} from "@/lib/server-db";
import { savedChatFile } from "@/lib/chat-files-constants";
import { promoteFiles } from "./artifacts";
import { assertSameRun, completeAttempt } from "./operations";
import {
  canonicalDigest,
  lockRun,
  milestone,
  runTransaction,
  RunError,
} from "./store";
import {
  isFinished,
  type EndStatus,
  type Lease,
  type RunRow,
  type RunWork,
} from "./types";

export function candidateDigest(work: RunWork) {
  return canonicalDigest({
    candidate: work.candidate,
    requirements: work.requirements,
    amendments: work.amendments,
  });
}

/** This predicate reads the stored checkpoint, never a caller's proposed verdicts.
 * Check provenance and the independent review are part of the same versioned decision. */
export function allChecked(work: RunWork, goalVersion: number) {
  const candidate = work.candidate;
  if (
    !candidate?.text.trim() ||
    candidate.goalVersion !== goalVersion ||
    work.next !== "publish" ||
    !work.requirements.length ||
    work.pending?.length ||
    work.checks.length !== work.requirements.length
  )
    return false;
  const hash = candidateDigest(work);
  if (work.reviewedDigest !== hash) return false;
  const seen = new Set<string>();
  for (const item of work.requirements) {
    if (
      !item.id ||
      !item.criterion.trim() ||
      seen.has(item.id) ||
      item.instruction < 0 ||
      item.instruction > work.amendments.length ||
      item.dependsOn.some((id) => !seen.has(id))
    )
      return false;
    const check = work.checks.find((c) => c.requirementId === item.id);
    if (
      !check ||
      !check.verifier ||
      check.goalVersion !== goalVersion ||
      check.candidateDigest !== hash ||
      !(
        check.status === "passed" ||
        (check.status === "exception" && item.exception && check.feedback)
      )
    )
      return false;
    seen.add(item.id);
  }
  return true;
}

async function authorizePublication(db: VercelPoolClient, row: RunRow) {
  if (
    row.remainingMs <= 0 ||
    row.status === "stopping" ||
    row.expiresAt ||
    !allChecked(row.work, row.goalVersion)
  )
    throw new RunError("unverified");
  const { rows } = await db.query<{ missing: boolean }>(
    `SELECT
      EXISTS (SELECT 1 FROM chat_run_actions WHERE run_id=$1 AND (
        state IN ('pending','proposed','executing','unknown') OR
        (effect IN ('local','external') AND state='succeeded' AND receipt_json IS NULL))) OR
      EXISTS (SELECT 1 FROM unnest($2::uuid[]) needed(id) WHERE NOT EXISTS
        (SELECT 1 FROM chat_run_sources WHERE run_id=$1 AND id=needed.id)) AS missing`,
    [row.id, [...new Set(row.work.checks.flatMap((check) => check.sourceIds))]],
  );
  if (rows[0]?.missing !== false) throw new RunError("unverified");
}

const labels: Record<EndStatus, string> = {
  completed: "Completed",
  partial: "Partial",
  blocked: "Blocked",
  cancelled: "Cancelled",
  failed: "Failed",
};
export type Finish =
  | { status: "completed" }
  | { status: Exclude<EndStatus, "completed">; reason: string };

/** Retries read the already committed turn. No new file or model-supplied answer may
 * be substituted between the last review and this final fenced publication. */
export async function settleRun(lease: Lease, finish: Finish) {
  if (lease.operation !== "finish") throw new RunError("invalid");
  const transaction = await runTransaction(async (db) => {
    const row = await lockRun(db, lease);
    if (isFinished(row.status)) return { turnId: row.turnId, nextId: null };
    assertSameRun(row, lease);
    if (!row.leaseLive || row.generation !== lease.generation || !row.slot)
      throw new RunError("stale");
    if ((row.status === "stopping") !== (finish.status === "cancelled"))
      throw new RunError("stale");
    const status = finish.status;
    const work = row.work;
    if (status === "completed") await authorizePublication(db, row);
    const reason =
      finish.status === "completed"
        ? null
        : finish.reason.trim().slice(0, 4000);
    if (status !== "completed" && !reason) throw new RunError("invalid");
    // A rejected candidate is not even included as a partial answer.
    const answer =
      finish.status === "completed"
        ? work.candidate!.text
        : `**${labels[status]}.** ${reason}`;
    const files = status === "completed" ? work.candidate!.files : [];
    await promoteFiles(db, row, files);
    const question = [
      row.input.text,
      ...work.amendments.map(
        (instruction) => "Updated instructions\n" + instruction,
      ),
    ].join("\n\n");
    const stored = await appendChatTurnInTransaction(db, {
      userId: row.userId,
      threadId: row.threadId,
      turnId: row.turnId,
      generatedTitle: row.input.text.split(/\r?\n/)[0]?.slice(0, 80),
      messages: [
        {
          role: "user",
          content: question,
          metadata: { runId: row.id, files: row.input.files },
        },
        {
          role: "assistant",
          content: answer,
          metadata: {
            runId: row.id,
            taskStatus: status,
            contractEvidence: [],
            agentMessages: status === "completed" ? work.history : [],
            files: files.map((f) => savedChatFile(f, row.threadId)),
          },
        },
      ],
    });
    const user = stored.find((m) => m.role === "user"),
      assistant = stored.find((m) => m.role === "assistant");
    if (!user || !assistant || user.position + 1 !== assistant.position)
      throw new RunError("conflict");
    if (status !== "completed") {
      await db.query(
        `UPDATE chat_run_actions SET state='obsolete' WHERE run_id=$1
        AND state IN ('pending','proposed','executing') AND effect IN ('read','draft')`,
        [row.id],
      );
    }
    await completeAttempt(db, row, {});
    const { rowCount } = await db.query(
      `UPDATE chat_runs SET status=$2,completed_at=clock_timestamp(),
       state_version=state_version+1,last_message=$3,user_message_id=$4,assistant_message_id=$5,
       slot_token=NULL,lease_until=NULL,delivery_until=NULL,frozen_at=NULL
       WHERE id=$1 AND lease_generation=$6 AND state_version=$7 AND goal_version=$8
       AND lease_until>clock_timestamp() AND ($2<>'completed' OR deadline_at>clock_timestamp())`,
      [
        row.id,
        status,
        labels[status],
        user.id,
        assistant.id,
        lease.generation,
        lease.version,
        lease.goalVersion,
      ],
    );
    if (!rowCount) throw new RunError("stale");
    await milestone(db, row.id);
    const next = await db.query<{ id: string }>(
      `UPDATE chat_runs SET status='starting',started_at=clock_timestamp(),
        deadline_at=clock_timestamp()+budget_minutes*interval '1 minute',last_message='Starting your task',
        state_version=state_version+1,next_wake_at=clock_timestamp(),recover_at=clock_timestamp()
        WHERE thread_id=$1 AND status='queued' RETURNING id`,
      [row.threadId],
    );
    const nextId = next.rows[0]?.id ?? null;
    if (nextId) await milestone(db, nextId);
    return { turnId: row.turnId, nextId, stored };
  });
  const stored =
    transaction.stored ??
    (await getChatTurnByTurnId(
      lease.userId,
      lease.threadId,
      transaction.turnId,
    ));
  if (!stored) throw new RunError("gone");
  return { stored, nextId: transaction.nextId };
}
