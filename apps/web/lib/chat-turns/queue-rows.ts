import type { VercelPoolClient } from "@vercel/postgres";
import {
  parseChatFileInfos,
  type ChatFileInfo,
} from "@/lib/chat-files-constants";
import {
  EFFORT_LEVELS,
  type EffortChoice,
  type EffortLevel,
  type QueueBlock,
  type QueuedMessage,
} from "@/lib/chat-turn-events";
import { MAX_QUEUED } from "./limits";

// The messages that wait in a chat for a turn of their own, in order. They belong to the chat, not to
// a turn, so they outlive every reply. Callers hold the chat's lock (lockThread) when they write.

type Db = Pick<VercelPoolClient, "query">;

/** One chat's queue as JSON for parseQueue; `$thread` is an SQL expression. */
export const queueSql = (thread: string) => `(SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', q.id, 'text', q.text, 'files', q.files_json, 'refs', q.artifact_refs, 'level', q.level,
    'blocked', q.blocked_reason,
    'retryAt', CASE WHEN isfinite(q.next_wake_at) THEN q.next_wake_at END) ORDER BY q.position), '[]')
  FROM chat_thread_queue q WHERE q.thread_id=${thread})`;

export function parseQueue(value: unknown): QueuedMessage[] {
  return (Array.isArray(value) ? value : []).map((item) => ({
    id: String(item.id),
    text: String(item.text),
    files: parseChatFileInfos(item.files),
    ...(item.refs?.length ? { refs: parseChatFileInfos(item.refs) } : {}),
    ...(EFFORT_LEVELS.includes(item.level) ? { level: item.level as EffortLevel } : {}),
    ...(item.blocked ? { blocked: item.blocked as QueueBlock } : {}),
    ...(item.retryAt ? { retryAt: new Date(item.retryAt).toISOString() } : {}),
  }));
}

export async function readQueue(
  db: Db,
  threadId: string,
): Promise<QueuedMessage[]> {
  const { rows } = await db.query<{ queue: unknown }>(
    `SELECT ${queueSql("$1::uuid")} AS queue`,
    [threadId],
  );
  return parseQueue(rows[0]!.queue);
}

/** A queued message without a level of its own is on Auto. */
export const queuedLevel = (level: EffortChoice) =>
  level === "auto" ? {} : { level };

/** Adds a message, first or last in line. False when the queue is full. */
export async function insertQueued(
  db: Db,
  threadId: string,
  message: Pick<QueuedMessage, "id" | "text" | "level" | "refs"> & {
    files: readonly ChatFileInfo[];
  },
  place: "first" | "last" = "last",
): Promise<boolean> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::integer AS n FROM chat_thread_queue WHERE thread_id=$1",
    [threadId],
  );
  const { n } = rows[0]!;
  if (n >= MAX_QUEUED) return false;
  // One place per message is checked at the commit, so all may move together.
  if (place === "first")
    await db.query(
      "UPDATE chat_thread_queue SET position=position+1 WHERE thread_id=$1",
      [threadId],
    );
  await db.query(
    "INSERT INTO chat_thread_queue(id,thread_id,position,text,files_json,level,artifact_refs) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [
      message.id,
      threadId,
      place === "first" ? 0 : n,
      message.text,
      JSON.stringify(message.files),
      message.level ?? null,
      JSON.stringify(message.refs ?? []),
    ],
  );
  return true;
}

/** Takes a message out and closes the gap. False when it is not there. */
export async function removeQueued(
  db: Db,
  threadId: string,
  id: string,
): Promise<boolean> {
  const { rows } = await db.query<{ position: number }>(
    "DELETE FROM chat_thread_queue WHERE thread_id=$1 AND id=$2 RETURNING position",
    [threadId, id],
  );
  if (!rows[0]) return false;
  await db.query(
    "UPDATE chat_thread_queue SET position=position-1 WHERE thread_id=$1 AND position>$2",
    [threadId, rows[0].position],
  );
  return true;
}

/** Remembers a command that changed the line, or the id of a message that has left it, so that a late
 * repeat of its request does nothing. It stays with the chat, whose turns can be deleted. */
export async function recordInQueue(db: Db, threadId: string, id: string) {
  await db.query("INSERT INTO chat_queue_commands(thread_id,command_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [threadId, id]);
}

export async function isRecorded(db: Db, threadId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query("SELECT 1 FROM chat_queue_commands WHERE thread_id=$1 AND command_id=$2", [threadId, id]);
  return Boolean(rowCount);
}

/** Says why the first message waits, and when to try again. Without a time only its owner sends it. One
 * whose file is gone keeps saying that: no other reason is as much in its way. */
export async function blockHead(
  db: Db,
  threadId: string,
  reason: QueueBlock,
  retryAt?: string,
): Promise<void> {
  await db.query(
    `UPDATE chat_thread_queue SET blocked_reason=$2,next_wake_at=$3::timestamptz
     WHERE thread_id=$1 AND position=0 AND blocked_reason IS DISTINCT FROM 'file_gone'`,
    [threadId, reason, retryAt ?? "infinity"],
  );
}
