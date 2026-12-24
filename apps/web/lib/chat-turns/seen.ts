import { sql } from "@vercel/postgres";
import { turnHandoffEnabled, turnsEnabled } from "@/lib/chat-runs/policy";
import { ensureSchema } from "@/lib/server-db";
import { ACTIVITY } from "./limits";
import { threadNews, threadNewsSql, type ThreadNews } from "./thread-news";

// What an owner has seen of their chats, on any device (chat_threads.seen_at).

/** When a turn had something to tell: it ended, or began to wait for its owner. For a run `r`. */
export const NEWS_AT = `coalesce(r.completed_at, CASE WHEN r.status='needs_input' THEN r.frozen_at END)`;

/**
 * The owner looks at this reply: as it ended, or, with `asked`, while it waited for them with these
 * requests open. If it has moved on since, the page did not show what it has to tell now, and nothing
 * counts as seen. Answers with what is still unread in the chat, or null when there is no such chat.
 */
export async function markSeen(
  userId: string,
  threadId: string,
  runId: string,
  asked: readonly string[] | null,
): Promise<ThreadNews | null> {
  await ensureSchema();
  await sql.query(
    `UPDATE chat_threads t SET seen_at=n.at FROM chat_runs r CROSS JOIN LATERAL (SELECT ${NEWS_AT} AS at) n
     WHERE t.id=$2 AND t.user_id=$1 AND r.id=$3 AND r.thread_id=t.id AND r.runtime_version>=4
       AND n.at>coalesce(t.seen_at,'-infinity')
       AND CASE WHEN $4::uuid[] IS NULL THEN r.completed_at IS NOT NULL
         ELSE r.status='needs_input' AND NOT EXISTS (SELECT 1 FROM chat_run_actions a
           WHERE a.run_id=r.id AND a.state='proposed' AND a.id<>ALL($4::uuid[])) END`,
    [userId, threadId, runId, asked],
  );
  const { rows } = await sql.query<{ activity: string | null; unread: boolean }>(
    `SELECT news.activity, news.unread FROM chat_threads t
     ${threadNewsSql({ id: "t.id", seen: "t.seen_at", recovers: "$3::boolean", turns: "$4::boolean" })}
     WHERE t.id=$2 AND t.user_id=$1`,
    [userId, threadId, turnHandoffEnabled(userId), turnsEnabled(userId)],
  );
  return rows[0] ? threadNews(rows[0]) : null;
}

export type ThreadActivity = {
  threads: ({ id: string } & ThreadNews)[];
  /** Something is being worked on right now, so it is worth asking again soon. */
  busy: boolean;
  /** When any chat last changed. A list that is older than this misses something. */
  latest?: string;
  /** Of chats last changed then or earlier, only those with a live turn were looked at. Absent when
   * all were. */
  notBefore?: string;
};

/**
 * The owner's chats that are not simply at rest: of the newest ones, and every one with a live turn,
 * however old, because it may wait for its owner. Much smaller than the list itself.
 */
export async function readActivity(userId: string): Promise<ThreadActivity> {
  await ensureSchema();
  // One statement, so the times belong to the same moment as the chats.
  const { rows } = await sql.query<{
    threads: { id: string; activity: string | null; unread: boolean; busy: boolean }[];
    latest: Date | null;
    notBefore: Date | null;
  }>(
    `WITH newest AS (SELECT id, seen_at, updated_at FROM chat_threads WHERE user_id=$1
       ORDER BY updated_at DESC, id DESC LIMIT ${ACTIVITY.threads}),
     looked AS (SELECT * FROM newest UNION SELECT t.id, t.seen_at, t.updated_at
       FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
       WHERE r.completed_at IS NULL AND r.status<>'queued' AND r.runtime_version>=4 AND t.user_id=$1)
     SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('id',t.id,'activity',news.activity,'unread',news.unread,
         'busy',news.busy) ORDER BY t.updated_at DESC, t.id DESC),'[]')
       FROM looked t
       ${threadNewsSql({ id: "t.id", seen: "t.seen_at", recovers: "$2::boolean", turns: "$3::boolean" })}
       WHERE news.activity IS NOT NULL OR news.unread) AS threads,
     (SELECT max(updated_at) FROM newest) AS latest,
     (SELECT updated_at FROM chat_threads WHERE user_id=$1 ORDER BY updated_at DESC, id DESC
       OFFSET ${ACTIVITY.threads} LIMIT 1) AS "notBefore"`,
    [userId, turnHandoffEnabled(userId), turnsEnabled(userId)],
  );
  const { threads, latest, notBefore } = rows[0]!;
  return {
    threads: threads.map((row) => ({ id: row.id, ...threadNews(row) })),
    busy: threads.some(({ busy }) => busy),
    ...(latest ? { latest: new Date(latest).toISOString() } : {}),
    ...(notBefore ? { notBefore: new Date(notBefore).toISOString() } : {}),
  };
}
