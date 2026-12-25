import { sql, type VercelPoolClient } from "@vercel/postgres";
import { lockThread, RunError } from "@/lib/chat-runs/store";
import { ensureSchema } from "@/lib/server-db";
import type { LiveTurn, TurnEventBody } from "@/lib/chat-turn-events";
import { ACTIVE_MS, LIVE_TURN_SQL, parseLiveTurn } from "./live";
import {
  newTurnWork,
  TurnError,
  type TurnOwner,
  type TurnRow,
} from "./types";

// Rows of unified turns: loading, locking, and the one snapshot a viewer sees.

export const TURN_COLUMNS = `r.id, r.thread_id AS "threadId", t.user_id AS "userId", r.turn_id AS "turnId",
  r.user_message_id AS "userMessageId", r.input_json AS input, r.input_digest AS digest, r.status,
  r.work_json AS work, r.effort_level AS level, r.segment, r.lease_generation AS generation,
  r.slot_token AS slot, coalesce(r.lease_until > clock_timestamp(), false) AS "leaseLive",
  r.host, r.dispatch_key AS "dispatchKey", r.workflow_id AS "workflowId",
  (r.completed_at IS NULL AND coalesce(r.lease_until <= clock_timestamp(), false) AND EXISTS (
    SELECT 1 FROM chat_run_attempts a WHERE a.run_id=r.id AND a.generation=r.lease_generation AND a.outcome IS NULL)) AS lost,
  r.event_seq AS "lastSeq", r.command_seq AS "commandSeq", r.inbox_seq AS "inboxSeq",
  r.authority_version AS "authorityVersion",
  (r.status='needs_input' AND r.next_wake_at<=clock_timestamp()) AS expired,
  r.wait_reason AS "waitReason", r.started_at AS "startedAt", ${ACTIVE_MS} AS "activeMs"`;

/** Take the owner's, thread's and run's locks in the order every task writer uses. */
export async function lockTurn(
  db: VercelPoolClient,
  ref: TurnOwner & { id: string },
): Promise<TurnRow> {
  await lockThread(db, ref).catch((error: unknown) => {
    throw error instanceof RunError ? new TurnError("gone") : error;
  });
  const { rows } = await db.query<TurnRow>(
    `SELECT ${TURN_COLUMNS} FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE r.id=$1 AND t.id=$2 AND t.user_id=$3 AND r.runtime_version>=4 FOR UPDATE OF r`,
    [ref.id, ref.threadId, ref.userId],
  );
  if (!rows[0]) throw new TurnError("gone");
  // A turn accepted by an earlier build may lack the fields added since.
  return { ...rows[0], work: { ...newTurnWork(rows[0].level), ...rows[0].work } };
}

/** What a viewer sees of a turn, read under its lock. */
export async function readLocked(
  db: Pick<VercelPoolClient, "query">,
  id: string,
): Promise<LiveTurn> {
  const { rows } = await db.query<{ turn: unknown }>(
    `SELECT ${LIVE_TURN_SQL} AS turn FROM chat_runs r WHERE r.id=$1`,
    [id],
  );
  return parseLiveTurn(rows[0]!.turn);
}

/** Whose run this is and of which kind, before any lock. */
export async function findRun(userId: string, id: string) {
  await ensureSchema();
  const { rows } = await sql.query<{ threadId: string; runtimeVersion: number }>(
    `SELECT r.thread_id AS "threadId", r.runtime_version AS "runtimeVersion"
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id WHERE r.id=$1 AND t.user_id=$2`,
    [id, userId],
  );
  return rows[0] ?? null;
}

export async function loadLiveTurn(
  userId: string,
  id: string,
): Promise<LiveTurn | null> {
  await ensureSchema();
  const { rows } = await sql.query<{ turn: unknown }>(
    `SELECT ${LIVE_TURN_SQL} AS turn FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE r.id=$1 AND t.user_id=$2 AND r.runtime_version>=4`,
    [id, userId],
  );
  return rows[0] ? parseLiveTurn(rows[0].turn) : null;
}

/** How a turn ended, for a host that lost it: null while it is live, or once it is deleted. */
export async function loadEnd(userId: string, id: string) {
  await ensureSchema();
  const { rows } = await sql.query<{
    status: Extract<TurnEventBody, { type: "done" }>["status"];
    messageId: string;
    seq: number;
  }>(
    `SELECT r.status, r.assistant_message_id AS "messageId", r.event_seq AS seq
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     WHERE r.id=$1 AND t.user_id=$2 AND r.completed_at IS NOT NULL`,
    [id, userId],
  );
  return rows[0] ?? null;
}
