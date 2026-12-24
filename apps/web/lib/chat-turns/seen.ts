import { sql } from "@vercel/postgres";
import { turnHandoffEnabled, turnsEnabled } from "@/lib/chat-runs/policy";
import { ensureSchema } from "@/lib/server-db";
import { ACTIVITY } from "./limits";
import { threadNews, threadNewsSql, type ThreadNews } from "./thread-news";

// What an owner has seen of their chats, on any device (chat_threads.seen_at).

/** When a turn had something to tell: it ended, or began to wait for its owner. For a run `r`. */
export const NEWS_AT = `coalesce(r.completed_at, CASE WHEN r.status='needs_input' THEN r.frozen_at END)`;

/**
 * The owner looks at this turn as it stands. Only news up to that turn's own counts as seen, so a
 * reply that ends while the page still shows an earlier one stays unread. False when there is no such
 * chat.
 */
export async function markSeen(
  userId: string,
  threadId: string,
  runId: string,
): Promise<boolean> {
  await ensureSchema();
  const { rows } = await sql.query<{ found: boolean }>(
    `WITH own AS (SELECT id FROM chat_threads WHERE id=$2 AND user_id=$1),
     news AS (SELECT ${NEWS_AT} AS at FROM chat_runs r JOIN own ON own.id=r.thread_id
       WHERE r.id=$3 AND r.runtime_version>=4),
     seen AS (UPDATE chat_threads t SET seen_at=news.at FROM news
       WHERE t.id=(SELECT id FROM own) AND news.at>coalesce(t.seen_at,'-infinity'))
     SELECT EXISTS (SELECT 1 FROM own) AS found`,
    [userId, threadId, runId],
  );
  return rows[0]!.found;
}

export type ThreadActivity = {
  threads: ({ id: string } & ThreadNews)[];
  /** Something is being worked on right now, so it is worth asking again soon. */
  busy: boolean;
  /** Chats last changed then or earlier were not looked at. Absent when all were. */
  notBefore?: string;
};

/** The owner's newest chats that are not simply at rest. Much smaller than the list itself. */
export async function readActivity(userId: string): Promise<ThreadActivity> {
  await ensureSchema();
  const [{ rows }, { rows: rest }] = await Promise.all([
    sql.query<{ id: string; activity: string | null; unread: boolean; busy: boolean }>(
      `SELECT t.id, news.activity, news.unread, news.busy
       FROM (SELECT id, seen_at, updated_at FROM chat_threads WHERE user_id=$1 ORDER BY updated_at DESC LIMIT ${ACTIVITY.threads}) t
       ${threadNewsSql({ id: "t.id", seen: "t.seen_at", recovers: "$2::boolean", turns: "$3::boolean" })}
       WHERE news.activity IS NOT NULL OR news.unread ORDER BY t.updated_at DESC, t.id`,
      [userId, turnHandoffEnabled(userId), turnsEnabled(userId)],
    ),
    sql.query<{ at: Date }>(
      `SELECT updated_at AS at FROM chat_threads WHERE user_id=$1 ORDER BY updated_at DESC OFFSET ${ACTIVITY.threads} LIMIT 1`,
      [userId],
    ),
  ]);
  return {
    threads: rows.map((row) => ({ id: row.id, ...threadNews(row) })),
    busy: rows.some(({ busy }) => busy),
    ...(rest[0] ? { notBefore: new Date(rest[0].at).toISOString() } : {}),
  };
}
