import { ACTIVITY } from "./limits";

// How a chat with unified turns stands, for the chat list. Imports no database code, because
// lib/server-db.ts lists chats with it.

export type ThreadNews = {
  /** `failed` only until its owner has seen it. */
  activity?: "working" | "needs_you" | "failed";
  /** Its newest reply ended, and its owner has not seen that. One they stopped themselves is no news. */
  unread?: true;
};

/**
 * A lateral join `news` (activity, unread, busy) for a chat. `seen` is its `seen_at`. `recovers` says
 * whether lost turns go on by themselves, and `turns` whether its owner has unified turns now: without
 * them nothing is unread. All are SQL expressions.
 */
export const threadNewsSql = (chat: { id: string; seen: string; recovers: string; turns: string }) => `
  LEFT JOIN LATERAL (
    SELECT r.lease_until>clock_timestamp()-${ACTIVITY.busySeconds}*interval '1 second' AND r.status='working' AS busy,
      CASE WHEN r.status='needs_input'
          OR (r.status='waiting' AND coalesce(r.wait_reason,'handoff_off')='handoff_off')
          OR (r.status='working' AND NOT ${chat.recovers} AND coalesce(r.lease_until<=clock_timestamp(),true))
        THEN 'needs_you' ELSE 'working' END AS activity
    FROM chat_runs r WHERE r.thread_id=${chat.id} AND r.completed_at IS NULL AND r.runtime_version>=4
  ) live ON true
  LEFT JOIN LATERAL (
    SELECT r.status, r.status<>'cancelled' AND r.completed_at>coalesce(${chat.seen},'-infinity') AS unread
    FROM chat_runs r WHERE r.thread_id=${chat.id} AND r.runtime_version>=4 AND r.completed_at IS NOT NULL
    ORDER BY r.completed_at DESC LIMIT 1
  ) ended ON ${chat.turns} AND live.activity IS NULL
  CROSS JOIN LATERAL (SELECT coalesce(ended.unread,false) AS unread, coalesce(live.busy,false) AS busy,
    coalesce(live.activity, CASE WHEN ended.unread AND ended.status='failed' THEN 'failed' END) AS activity) news`;

export const threadNews = (row: { activity: string | null; unread: boolean }): ThreadNews => ({
  ...(row.activity ? { activity: row.activity as ThreadNews["activity"] } : {}),
  ...(row.unread ? { unread: true } : {}),
});
