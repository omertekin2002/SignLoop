import { setTimeout as delay } from "node:timers/promises";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { turnPushEnabled, turnPushOwners } from "@/lib/chat-runs/policy";
import { runTransaction } from "@/lib/chat-runs/store";
import { configuredVapidKeys, sendPush, type PushSubscriptionKeys } from "@/lib/push";
import { ensureSchema } from "@/lib/server-db";
import type { HostOutcome } from "./host";
import { NOTICE } from "./limits";
import { NEWS_AT } from "./seen";
import { lockTurn } from "./store";
import type { TurnOwner, TurnRow } from "./types";

// Notifications about a turn: it ended, or it waits for its owner. Whoever stopped working on the
// turn sends them, after everything else is saved, and the sweep makes up for one that was lost.
// The turn's row says what was sent last (`work_json.notice`), and that is written before anything is
// sent. So a notification is sent at most once, however many hosts and sweeps try. If the process
// dies in between, it is not sent at all.
//
// Nothing is sent about a chat its owner is looking at. A focused page reports what it shows
// (seen.ts), and has NOTICE.graceMs for that.

type TurnRef = TurnOwner & { id: string };

/** Names each piece of news of a turn `r` once: its end, or one batch of requests. Null when it has
 * none. Who stopped a reply knows. */
const NEWS_KEY = `CASE WHEN r.completed_at IS NOT NULL THEN CASE WHEN r.status<>'cancelled' THEN 'end' END
  WHEN r.status='needs_input' AND r.next_wake_at>clock_timestamp()
    THEN 'ask:'||(r.work_json#>>'{checkpoint,pending,batch}') END`;

function wordsFor(row: TurnRow): string {
  switch (row.status) {
    case "needs_input":
      return row.work.checkpoint?.pending?.calls.some(({ kind }) => kind !== "question")
        ? "Waiting for your approval"
        : "SignLoop has a question for you";
    case "completed":
      return "Your reply is ready";
    case "failed":
      return "A reply could not be finished";
    default:
      return "A reply is partly done";
  }
}

type Notice = {
  body: string;
  subscriptions: (PushSubscriptionKeys & { id: string })[];
};

/** A title is the owner's or the model's text. A notification shows one line of it. */
const oneLine = (title: string) => {
  const line = title.replace(/[\p{C}\s]+/gu, " ").trim();
  return [...line].length > 80 ? `${[...line].slice(0, 79).join("")}…` : line;
};

/**
 * Record under the turn's lock that this news is being sent. Null when there is nothing to send, also
 * when the turn has something newer to tell: whoever waited for the older news did not wait for that.
 */
async function claimNotice(
  db: VercelPoolClient,
  ref: TurnRef,
  key: string,
): Promise<Notice | null> {
  const row = await lockTurn(db, ref);
  if (row.work.notice === key) return null;
  const { rows } = await db.query<{ title: string; titles: boolean; subscriptions: Notice["subscriptions"] }>(
    `SELECT t.title, coalesce(u.notify_titles,false) AS titles,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'endpoint',s.endpoint,'keys',s.keys)),'[]')
        FROM push_subscriptions s WHERE s.user_id=t.user_id AND s.created_at<=n.at) AS subscriptions
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     LEFT JOIN user_settings u ON u.user_id=t.user_id
     CROSS JOIN LATERAL (SELECT ${NEWS_AT} AS at) n
     WHERE r.id=$1 AND ${NEWS_KEY}=$2 AND n.at>coalesce(t.seen_at,'-infinity')
       AND n.at>clock_timestamp()-${NOTICE.maxAgeSeconds}*interval '1 second'`,
    [row.id, key],
  );
  const found = rows[0];
  if (!found?.subscriptions.length) return null;
  await db.query(
    "UPDATE chat_runs SET work_json=jsonb_set(work_json,'{notice}',to_jsonb($2::text)) WHERE id=$1",
    [row.id, key],
  );
  return {
    subscriptions: found.subscriptions,
    body: found.titles ? `${wordsFor(row)}: ${oneLine(found.title)}` : wordsFor(row),
  };
}

/** Tell the owner's browsers this news, if it still is news and they have not seen it. Never throws. */
async function sendNotice(ref: TurnRef, key: string): Promise<void> {
  try {
    const keys = turnPushEnabled(ref.userId) ? configuredVapidKeys() : null;
    if (!keys) return;
    const notice = await runTransaction((db) => claimNotice(db, ref, key));
    if (!notice) return;
    const payload = JSON.stringify({
      body: notice.body,
      tag: ref.threadId,
      url: `/dashboard?thread=${ref.threadId}&reply=${ref.id}`,
    });
    const gone = await Promise.all(
      notice.subscriptions.map(async (subscription) =>
        (await sendPush(subscription, payload, {
          keys,
          ttlSeconds: NOTICE.ttlSeconds,
          topic: ref.threadId,
          timeoutMs: NOTICE.sendMs,
        })) === "gone"
          ? [subscription]
          : [],
      ),
    );
    for (const { id, keys: used } of gone.flat())
      // Unless the browser has subscribed again meanwhile, with new keys.
      await sql.query("DELETE FROM push_subscriptions WHERE id=$1 AND keys=$2", [
        id,
        JSON.stringify(used),
      ]);
  } catch (error) {
    // A deleted chat or account has nobody to tell.
    console.error("Turn notification failed", {
      name: error instanceof Error ? error.name : "unknown",
    });
  }
}

/**
 * After a host stopped working on a turn. Nothing waits for this: the caller has done everything else
 * and only keeps its function alive. Never throws.
 */
export async function notifyOwner(ref: TurnRef, outcome: HostOutcome): Promise<void> {
  if (outcome !== "ended" && outcome !== "asked") return;
  let key: string | null;
  try {
    if (!turnPushEnabled(ref.userId) || !configuredVapidKeys()) return;
    await ensureSchema();
    const { rows } = await sql.query<{ key: string | null }>(
      `SELECT ${NEWS_KEY} AS key FROM chat_runs r
       WHERE r.id=$1 AND EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id=$2)`,
      [ref.id, ref.userId],
    );
    key = rows[0]?.key ?? null;
  } catch {
    // The sweep makes up for it.
    return;
  }
  if (!key) return;
  // From here this news has its whole time to be seen. News that comes meanwhile has a wait of its own.
  await delay(NOTICE.graceMs);
  await sendNotice(ref, key);
}

/** For the sweep: news whose host was lost before it could tell, and ends no host was there for. */
export async function sendDueNotices(limit: number, mayGoOn: () => boolean): Promise<void> {
  const owners = turnPushOwners();
  if (!owners.length || !configuredVapidKeys()) return;
  await ensureSchema();
  const { rows } = await sql.query<TurnRef & { key: string }>(
    `SELECT r.id, t.id AS "threadId", t.user_id AS "userId", ${NEWS_KEY} AS key
     FROM chat_threads t JOIN chat_runs r ON r.thread_id=t.id
     CROSS JOIN LATERAL (SELECT ${NEWS_AT} AS at) n
     WHERE t.user_id=ANY($1::text[]) AND r.runtime_version>=4
       AND n.at BETWEEN clock_timestamp()-${NOTICE.maxAgeSeconds}*interval '1 second'
         AND clock_timestamp()-$3::integer*interval '1 millisecond'
       AND n.at>coalesce(t.seen_at,'-infinity')
       AND ${NEWS_KEY} IS NOT NULL AND r.work_json->>'notice' IS DISTINCT FROM ${NEWS_KEY}
       AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id=t.user_id AND s.created_at<=n.at)
     ORDER BY n.at DESC LIMIT $2`,
    [owners, limit, NOTICE.graceMs],
  );
  await Promise.all(rows.map(({ key, ...ref }) => (mayGoOn() ? sendNotice(ref, key) : undefined)));
}
