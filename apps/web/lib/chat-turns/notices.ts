import { setTimeout as delay } from "node:timers/promises";
import { sql, type VercelPoolClient } from "@vercel/postgres";
import { turnPushEnabled, turnPushOwners } from "@/lib/chat-runs/policy";
import { runTransaction } from "@/lib/chat-runs/store";
import { isFinished } from "@/lib/chat-runs/types";
import { configuredVapidKeys, sendPush, type PushSubscriptionKeys } from "@/lib/push";
import { hasPushSubscription } from "@/lib/push-store";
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

/** What there is to tell about a turn as it stands: a key that names it once, and the words. */
function newsOf(row: TurnRow): { key: string; words: string } | null {
  if (row.status === "needs_input") {
    const pending = row.work.checkpoint?.pending;
    if (row.expired || !pending) return null;
    return {
      key: `ask:${pending.batch}`,
      words: pending.calls.some(({ kind }) => kind !== "question")
        ? "Waiting for your approval"
        : "SignLoop has a question for you",
    };
  }
  // Who stopped it knows.
  if (!isFinished(row.status) || row.status === "cancelled") return null;
  return {
    key: "end",
    words:
      row.status === "completed"
        ? "Your reply is ready"
        : row.status === "failed"
          ? "A reply could not be finished"
          : "A reply is partly done",
  };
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

/** Record under the turn's lock that this news is being sent. Null when there is nothing to send. */
async function claimNotice(db: VercelPoolClient, ref: TurnRef): Promise<Notice | null> {
  const row = await lockTurn(db, ref);
  const news = newsOf(row);
  if (!news || row.work.notice === news.key) return null;
  const { rows } = await db.query<{ title: string; titles: boolean; subscriptions: Notice["subscriptions"] }>(
    `SELECT t.title, u.notify_titles AS titles,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'endpoint',s.endpoint,'keys',s.keys)),'[]')
        FROM push_subscriptions s WHERE s.user_id=t.user_id AND s.created_at<=n.at) AS subscriptions
     FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id
     JOIN user_settings u ON u.user_id=t.user_id AND u.notify='push'
     CROSS JOIN LATERAL (SELECT ${NEWS_AT} AS at) n
     WHERE r.id=$1 AND n.at>coalesce(t.seen_at,'-infinity')
       AND n.at>clock_timestamp()-${NOTICE.maxAgeSeconds}*interval '1 second'`,
    [row.id],
  );
  const found = rows[0];
  if (!found?.subscriptions.length) return null;
  await db.query(
    "UPDATE chat_runs SET work_json=jsonb_set(work_json,'{notice}',to_jsonb($2::text)) WHERE id=$1",
    [row.id, news.key],
  );
  return {
    subscriptions: found.subscriptions,
    body: found.titles ? `${news.words}: ${oneLine(found.title)}` : news.words,
  };
}

/** Tell the owner's browsers about this turn, if there is something they have not seen. Never throws. */
async function sendNotice(ref: TurnRef): Promise<void> {
  try {
    const keys = turnPushEnabled(ref.userId) ? configuredVapidKeys() : null;
    if (!keys) return;
    const notice = await runTransaction((db) => claimNotice(db, ref));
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
  try {
    if (!turnPushEnabled(ref.userId) || !configuredVapidKeys()) return;
    if (!(await hasPushSubscription(ref.userId))) return;
  } catch {
    return;
  }
  await delay(NOTICE.graceMs);
  await sendNotice(ref);
}

/** For the sweep: news whose host was lost before it could tell, and ends no host was there for. */
export async function sendDueNotices(limit: number, mayGoOn: () => boolean): Promise<void> {
  const owners = turnPushOwners();
  if (!owners.length || !configuredVapidKeys()) return;
  await ensureSchema();
  const { rows } = await sql.query<TurnRef>(
    `SELECT r.id, t.id AS "threadId", t.user_id AS "userId"
     FROM user_settings u JOIN chat_threads t ON t.user_id=u.user_id JOIN chat_runs r ON r.thread_id=t.id
     CROSS JOIN LATERAL (SELECT ${NEWS_AT} AS at) n
     WHERE u.user_id=ANY($1::text[]) AND u.notify='push' AND r.runtime_version>=4 AND r.status<>'cancelled'
       AND n.at BETWEEN clock_timestamp()-${NOTICE.maxAgeSeconds}*interval '1 second'
         AND clock_timestamp()-$3::integer*interval '1 millisecond'
       AND n.at>coalesce(t.seen_at,'-infinity')
       AND r.work_json->>'notice' IS DISTINCT FROM CASE WHEN r.completed_at IS NULL
         THEN 'ask:'||(r.work_json#>>'{checkpoint,pending,batch}') ELSE 'end' END
       AND EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id=u.user_id AND s.created_at<=n.at)
     ORDER BY n.at DESC LIMIT $2`,
    [owners, limit, NOTICE.graceMs],
  );
  await Promise.all(rows.map((ref) => (mayGoOn() ? sendNotice(ref) : undefined)));
}
